import type { HTMLAttributes, ReactNode } from 'react'
import { createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

import { ExpandTrack } from './expand-track.js'
import { Icon } from './icon.js'
import type { IconName } from './icon-set.js'
import { IconTile } from './icon-tile.js'
import { PushExitLayer } from './push-exit-layer.js'
import { usePushMotion } from './push-motion.js'
import { PushHeader, searchParamRoute, usePushNavigation } from './push-stack.js'
import { Tooltip } from './tooltip.js'

type DataAttributes = { [name: `data-${string}`]: string | number | boolean | undefined }

/** Dispatched (bubbling) from inside a subpage that finished, to close it at once. */
export const SUBPAGE_CLOSE_EVENT = 'agnes:settings-subpage-close'
/** A settings owner wrote a URL without a browser history traversal. */
export const SETTINGS_ROUTE_EVENT = 'agnes:settings-location'

/** The history entry a subpage adds; browser back pops to the depth it names. */
const HISTORY_KEY = 'agnesSettingsSubpage'

type SubpageFrame = {
  /** Open subpages, outermost first. */
  stack: readonly string[]
  open(id: string): void
  back(): void
  backTo(depth: number): void
  /** Close the top page at once, for a page that finished (no back step to land on). */
  finish(): void
  /** The page's own title: the breadcrumb's first level. */
  rootTitle: ReactNode
  title(id: string): ReactNode
  setTitle(id: string, title: ReactNode): void
  /** Where an open subpage puts its header and its body. */
  header: HTMLElement | null
  host(id: string): HTMLElement | null
}
const SubpageContext = createContext<SubpageFrame | undefined>(undefined)

/** An overlay blocks subpage Escape only when genuinely visible on screen (never a retained 0px/hidden portal). */
function isOverlayVisible(el: Element, hasLayout: boolean): boolean {
  if (el.getAttribute('aria-hidden') === 'true' || el.closest('[hidden], [aria-hidden="true"]')) return false
  const style = window.getComputedStyle(el)
  if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false
  if (hasLayout) {
    const rect = el.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return false
    if (el.classList.contains('ant-modal-wrap')) {
      const modal = el.querySelector('.ant-modal')
      if (modal) {
        const modalStyle = window.getComputedStyle(modal)
        if (
          modalStyle.display === 'none' ||
          modalStyle.visibility === 'hidden' ||
          modalStyle.opacity === '0'
        ) {
          return false
        }
        const modalRect = modal.getBoundingClientRect()
        if (modalRect.width <= 0 || modalRect.height <= 0) return false
      }
    }
  }
  return true
}

/** Pressing Escape inside an open subpage pops one subpage level instead of closing the dialog. */
function useSubpageEscape(root: { current: HTMLDivElement | null }, depth: number, back: () => void): void {
  useEffect(() => {
    const dialog = root.current?.closest('dialog')
    if (!dialog || !depth) return
    let poppedOnKeyDown = false
    let deferredCancel = false
    let deferCancelTimer: ReturnType<typeof setTimeout> | undefined
    const clearDeferredCancel = () => {
      deferredCancel = false
      if (deferCancelTimer !== undefined) {
        clearTimeout(deferCancelTimer)
        deferCancelTimer = undefined
      }
    }
    const deferCancelOnce = () => {
      deferredCancel = true
      deferCancelTimer = setTimeout(clearDeferredCancel, 250)
    }
    const hasNestedOverlay = () => {
      const dialogRect = dialog.getBoundingClientRect()
      const hasLayout = dialogRect.width > 0 && dialogRect.height > 0
      const overlays = [
        ...dialog.querySelectorAll('dialog[open]'),
        ...document.querySelectorAll(
          '.ant-modal-wrap, .ant-select-dropdown:not(.ant-select-dropdown-hidden), .ant-dropdown:not(.ant-dropdown-hidden), .ant-popover:not(.ant-popover-hidden), .agh-popover, .agh-menu-popup, .select-picker-panel',
        ),
      ]
      return overlays.some((el) => isOverlayVisible(el, hasLayout))
    }
    const popSubpage = () => {
      const node = root.current
      if (!node || node.closest('[hidden]') || hasNestedOverlay()) return false
      const discardPrompt = node.querySelector<HTMLElement>('.account-page-host #config-account-discard')
      if (discardPrompt && !discardPrompt.hidden && !discardPrompt.closest('[hidden]')) {
        const keep = discardPrompt.querySelector<HTMLButtonElement>('#config-account-keep')
        if (keep) {
          keep.click()
          return true
        }
      }
      const accountCancel = node.querySelector<HTMLButtonElement>('.account-page-host #config-account-cancel')
      if (accountCancel && !accountCancel.closest('[hidden]')) {
        accountCancel.click()
        return true
      }
      back()
      return true
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || !dialog.open) return
      clearDeferredCancel()
      const target = event.target instanceof Element ? event.target : null
      if (target?.closest('dialog') && target.closest('dialog') !== dialog) return
      // Inside a search input with text, let Escape clear the query first without popping the subpage.
      if (
        target instanceof HTMLInputElement &&
        (target.type === 'search' || target.type === 'text') &&
        target.closest('[role="search"], .account-provider-search') &&
        target.value.length > 0
      ) {
        deferCancelOnce()
        return
      }
      if (hasNestedOverlay()) {
        deferCancelOnce()
        return
      }
      if (!popSubpage()) return
      poppedOnKeyDown = true
      queueMicrotask(() => {
        poppedOnKeyDown = false
      })
      event.preventDefault()
      event.stopPropagation()
    }
    // Chromium's modal <dialog> CloseWatcher fires `cancel` even when Escape is handled on keydown
    // or when focus fell to <body>; intercept it so Escape never closes the whole Settings dialog.
    const onCancel = (event: Event) => {
      if (event.target !== dialog || !dialog.open) return
      if (deferredCancel) {
        clearDeferredCancel()
        event.preventDefault()
        event.stopImmediatePropagation()
        return
      }
      if (poppedOnKeyDown || popSubpage()) {
        event.preventDefault()
        event.stopImmediatePropagation()
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    dialog.addEventListener('cancel', onCancel, true)
    return () => {
      clearDeferredCancel()
      window.removeEventListener('keydown', onKeyDown, true)
      dialog.removeEventListener('cancel', onCancel, true)
    }
  }, [depth, back, root])
}

/**
 * A settings page that can drill into subpages: `header` is the page's own header, shown while no
 * subpage is open. A subpage replaces the header and the body in the same dialog; its header line is
 * the breadcrumb (「General › Memory files」), whose levels and the browser's back button return. The page body stays mounted, so its state
 * survives. The stack is the shared push navigation (`usePushNavigation`) every page uses.
 */
export function SettingsSubpageFrame({
  header,
  rootTitle,
  routeId,
  children,
  ...props
}: HTMLAttributes<HTMLDivElement> &
  DataAttributes & { header: ReactNode; rootTitle?: ReactNode; routeId?: string | undefined }) {
  const route = useMemo(() => {
    if (!routeId) return undefined
    const address = searchParamRoute('settings')
    return {
      read: () => {
        const levels = address.read()
        return levels[0] === routeId ? levels.slice(1) : []
      },
      href: (stack: readonly string[]) => address.href([routeId, ...stack]),
    }
  }, [routeId])
  const { frame: root, exit, beforeChange } = usePushMotion()
  const nav = usePushNavigation({
    historyKey: HISTORY_KEY,
    route,
    locationEvent: SETTINGS_ROUTE_EVENT,
    beforeChange,
  })
  const { stack, reset, finish } = nav
  const [headerHost, setHeaderHost] = useState<HTMLElement | null>(null)
  const [hosts, setHosts] = useState<Readonly<Record<string, HTMLElement>>>({})
  const [titles, setTitles] = useState<Readonly<Record<string, ReactNode>>>({})
  // Closing the dialog leaves its subpages: it opens again on the page itself.
  useEffect(() => {
    const dialog = root.current?.closest('dialog')
    if (!dialog) return
    dialog.addEventListener('close', reset)
    return () => dialog.removeEventListener('close', reset)
  }, [reset, root])
  // An open subpage (including direct URL links on narrow viewports) must always show detail view.
  useEffect(() => {
    if (!stack.length) return
    const shell = root.current?.closest<HTMLElement>('#config-form')
    if (shell) shell.dataset.settingsView = 'detail'
  }, [stack.length, root])
  useSubpageEscape(root, stack.length, nav.back)
  // A subpage that finished by itself (a saved form) closes at once.
  useEffect(() => {
    const node = root.current
    if (!node) return
    const close = (event: Event) => {
      event.stopPropagation()
      finish()
    }
    node.addEventListener(SUBPAGE_CLOSE_EVENT, close)
    return () => node.removeEventListener(SUBPAGE_CLOSE_EVENT, close)
  }, [finish, root])
  // One stable ref per subpage: a new callback each render would detach and attach it again.
  const hostRefs = useRef(new Map<string, (node: HTMLDivElement | null) => void>())
  const hostRef = (id: string) => {
    let ref = hostRefs.current.get(id)
    if (!ref) {
      ref = (node) =>
        setHosts((current) => {
          if (node ? current[id] === node : !current[id]) return current
          const next = { ...current }
          if (node) next[id] = node
          else delete next[id]
          return next
        })
      hostRefs.current.set(id, ref)
    }
    return ref
  }
  const setTitle = useCallback(
    (id: string, title: ReactNode) =>
      setTitles((known) => (known[id] === title ? known : { ...known, [id]: title })),
    [],
  )
  /** Openers for pushed subpage levels, restored when a level pops via Back, Escape, or browser history. */
  const openersRef = useRef(new Map<string, HTMLElement>())
  const prevStackRef = useRef(stack)
  const openWithFocus = useCallback(
    (id: string) => {
      const active = document.activeElement
      if (active instanceof HTMLElement && root.current?.contains(active)) {
        openersRef.current.set(id, active)
      }
      nav.open(id)
    },
    [nav.open, root],
  )
  useEffect(() => {
    const prev = prevStackRef.current
    prevStackRef.current = stack
    if (stack.length >= prev.length) return
    const popped = prev[stack.length]
    if (!popped) return
    const saved = openersRef.current.get(popped)
    openersRef.current.delete(popped)
    const restore = () => {
      const node = root.current
      if (!node || node.closest('[hidden]')) return
      const dialog = node.closest('dialog')
      if (dialog && !dialog.open) return
      const active = document.activeElement
      const lost =
        !active || active === document.body || !active.isConnected || Boolean(active.closest('[hidden]'))
      if (!lost) return
      const target =
        saved?.isConnected && !saved.closest('[hidden]')
          ? saved
          : node.querySelector<HTMLElement>(
              `[data-settings-drill="${popped.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"]`,
            )
      if (target && !target.closest('[hidden]')) target.focus({ preventScroll: true })
    }
    if (typeof requestAnimationFrame === 'function') {
      const frame = requestAnimationFrame(restore)
      return () => cancelAnimationFrame(frame)
    }
    restore()
  }, [stack, root])
  const frame = useMemo<SubpageFrame>(
    () => ({
      stack,
      open: openWithFocus,
      back: nav.back,
      backTo: nav.backTo,
      finish: nav.finish,
      rootTitle,
      title: (id) => titles[id] ?? id,
      setTitle,
      header: headerHost,
      host: (id) => (stack.includes(id) ? (hosts[id] ?? null) : null),
    }),
    [stack, openWithFocus, nav.back, nav.backTo, nav.finish, rootTitle, titles, setTitle, headerHost, hosts],
  )
  const top = stack.at(-1)
  // Register each empty slot with its navigation row. Known pages then mount their content
  // with the navigation commit, while closed pages have no live content or subscriptions.
  const pageIds = new Set([...Object.keys(titles), ...stack])
  return (
    <SubpageContext.Provider value={frame}>
      <div
        {...props}
        ref={root}
        className={['agnes-settings-subpage-frame', props.className].filter(Boolean).join(' ')}
        data-subpage={top}
      >
        <div data-push-surface="contents" className="agnes-settings-subpage-main-header" hidden={!!top}>
          {header}
        </div>
        <div
          data-push-surface="contents"
          ref={setHeaderHost}
          className="agnes-settings-subpage-header"
          hidden={!top}
        />
        <div data-push-surface="contents" className="agnes-settings-subpage-main" hidden={!!top}>
          {children}
        </div>
        {[...pageIds].map((id) => (
          <div
            key={id}
            ref={hostRef(id)}
            data-push-surface="box"
            className="agnes-settings-subpage-body agnes-settings-page-body"
            data-testid={stack.includes(id) ? `settings-subpage-${id}` : undefined}
            hidden={id !== top}
          />
        ))}
        <PushExitLayer exit={exit} />
      </div>
    </SubpageContext.Provider>
  )
}

/** The subpages open in the nearest frame, outermost first. */
export function useSettingsSubpages(): {
  stack: readonly string[]
  open(id: string): void
  back(): void
  /** Close the open subpage at once, because what it was for is finished. */
  close(): void
  /** Whether a settings page with subpages encloses this component. */
  available: boolean
} {
  const frame = useContext(SubpageContext)
  return frame
    ? {
        stack: frame.stack,
        open: frame.open,
        back: frame.back,
        close: frame.finish,
        available: true,
      }
    : { stack: [], open: () => {}, back: () => {}, close: () => {}, available: false }
}

/**
 * A settings subpage that something other than a row opens: a preview button, a finished lookup.
 * The caller pushes `id` with `open` and closes it with `close`; the page renders here, under the
 * frame's breadcrumb, and nothing renders while it is closed or outside a frame.
 */
export function SettingsSubpage({
  id,
  title,
  description,
  children,
}: {
  id: string
  /** The breadcrumb's last level, named the way an opening row would name it. */
  title: ReactNode
  /** One line under the breadcrumb, for assistive tech only. */
  description?: ReactNode
  children?: ReactNode
}) {
  const frame = useContext(SubpageContext)
  const setTitle = frame?.setTitle
  const isTop = frame?.stack.at(-1) === id
  useEffect(() => setTitle?.(id, title), [setTitle, id, title])
  const body = frame?.host(id)
  return (
    <>
      {/* Same header every drilled page gets: the breadcrumb is the way back. */}
      {isTop &&
        frame?.header &&
        createPortal(<SettingsSubpageHeader id={id} title={title} description={description} />, frame.header)}
      {body && children !== undefined && children !== null && children !== false
        ? createPortal(children, body)
        : null}
    </>
  )
}

/** The inside of a row: optional icon tile, name with an optional hint and ⓘ, then value and control. */
function RowCopy({
  label,
  hint,
  info,
  icon,
  leading,
}: {
  label: ReactNode
  hint?: ReactNode
  info?: string | undefined
  icon?: IconName | undefined
  leading?: ReactNode
}) {
  return (
    <>
      {leading}
      {icon && <IconTile name={icon} />}
      <span className="agnes-settings-item-copy">
        <span className="agnes-settings-item-label">
          {label}
          {info && <SettingsInfo text={info} />}
        </span>
        {hint && <span className="agnes-settings-item-description">{hint}</span>}
      </span>
    </>
  )
}

/** The explanation a row no longer prints: an ⓘ beside the name, read on hover or focus. */
export function SettingsInfo({ text }: { text: string }) {
  return (
    <Tooltip title={text}>
      <span
        className="agnes-settings-info agh-touch-target"
        // biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard users reach the explanation by focus.
        tabIndex={0}
        aria-label={text}
        role="note"
      >
        <Icon name="info" />
      </span>
    </Tooltip>
  )
}

/**
 * A row that opens a subpage: its name, a short hint, the current value and ›. The subpage's title
 * (the breadcrumb's last level) and actions take the header line while it is open, the description
 * is read to assistive tech only; `children` is its body. The
 * row's element is the deep-link target `settings-subsection-<id>`: revealing it opens the subpage.
 */
export function SettingsDrill({
  id,
  label,
  hint,
  info,
  icon,
  leading,
  value,
  title,
  description,
  actions,
  disabled,
  children,
  ...props
}: Omit<HTMLAttributes<HTMLButtonElement>, 'title' | 'id'> &
  DataAttributes & {
    id: string
    label: ReactNode
    hint?: ReactNode
    info?: string | undefined
    icon?: IconName | undefined
    leading?: ReactNode
    value?: ReactNode
    /** The subpage title; the row's name when absent. */
    title?: ReactNode
    description?: ReactNode
    actions?: ReactNode
    disabled?: boolean | undefined
    children?: ReactNode
  }) {
  const frame = useContext(SubpageContext)
  const isOpen = !!frame?.stack.includes(id)
  const isTop = frame?.stack.at(-1) === id
  const body = frame?.host(id)
  const pageTitle = title ?? label
  const setTitle = frame?.setTitle
  useEffect(() => setTitle?.(id, pageTitle), [setTitle, id, pageTitle])
  return (
    <>
      <button
        type="button"
        {...props}
        id={`settings-subsection-${id}`}
        data-settings-drill={id}
        data-testid={props['data-testid'] ?? `settings-drill-${id}`}
        className={['agnes-settings-item', 'agnes-settings-drill', props.className].filter(Boolean).join(' ')}
        aria-haspopup="true"
        aria-expanded={isOpen}
        disabled={disabled}
        onClick={(event) => {
          props.onClick?.(event)
          if (!event.defaultPrevented) frame?.open(id)
        }}
      >
        <RowCopy label={label} hint={hint} info={info} icon={icon} leading={leading} />
        {value !== undefined && value !== null && value !== false && (
          <span className="agnes-settings-value">{value}</span>
        )}
        <Icon name="chevron-right" className="agnes-settings-chevron" />
      </button>
      {isTop &&
        frame?.header &&
        createPortal(
          <SettingsSubpageHeader id={id} title={pageTitle} description={description} actions={actions} />,
          frame.header,
        )}
      {isOpen && body && createPortal(children, body)}
    </>
  )
}

function SettingsSubpageHeader({
  id,
  title,
  description,
  actions,
}: {
  id: string
  title: ReactNode
  description?: ReactNode
  actions?: ReactNode
}) {
  const frame = useContext(SubpageContext)
  if (!frame) return null
  const depth = frame.stack.indexOf(id)
  const crumbs = [
    ...(frame.rootTitle === undefined ? [] : [frame.rootTitle]),
    ...frame.stack.slice(0, depth).map((level) => frame.title(level)),
  ]
  // Without a root title the crumbs start at the first subpage, one level shorter.
  const offset = frame.rootTitle === undefined ? 1 : 0
  return (
    <PushHeader
      line
      className="config-heading agnes-settings-page-heading agnes-settings-page-top"
      title={title}
      crumbs={crumbs}
      description={description}
      actions={actions}
      onBack={frame.back}
      onCrumb={(level) => frame.backTo(level + offset)}
      testIds={{ header: 'settings-subpage-header', back: 'settings-subpage-back' }}
    />
  )
}

/**
 * A row that opens in place: the details sit beneath it, inside the same group, until it is
 * clicked again. Used for one error's details or one runtime record.
 */
export function SettingsExpand({
  label,
  hint,
  info,
  icon,
  leading,
  value,
  defaultOpen = false,
  open: controlledOpen,
  onOpenChange,
  children,
  ...props
}: Omit<HTMLAttributes<HTMLDivElement>, 'title'> &
  DataAttributes & {
    label: ReactNode
    hint?: ReactNode
    info?: string | undefined
    icon?: IconName | undefined
    leading?: ReactNode
    value?: ReactNode
    defaultOpen?: boolean
    /** Controlled expansion; omit to let the row keep its own state. */
    open?: boolean
    onOpenChange?(open: boolean): void
    children?: ReactNode
  }) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen)
  const open = controlledOpen ?? uncontrolledOpen
  const [visited, setVisited] = useState(open)
  if (open && !visited) setVisited(true)
  const contentId = useId()
  const testId = props['data-testid']
  const toggle = () => {
    const next = !open
    if (controlledOpen === undefined) setUncontrolledOpen(next)
    onOpenChange?.(next)
  }
  return (
    <div {...props} className={['agnes-settings-expand', props.className].filter(Boolean).join(' ')}>
      <button
        type="button"
        className="agnes-settings-item agnes-settings-drill"
        aria-expanded={open}
        aria-controls={contentId}
        data-testid={testId ? `${testId}-toggle` : undefined}
        onClick={toggle}
      >
        <RowCopy label={label} hint={hint} info={info} icon={icon} leading={leading} />
        {value !== undefined && value !== null && value !== false && (
          <span className="agnes-settings-value">{value}</span>
        )}
        <Icon name="chevron-right" className="agnes-settings-chevron" />
      </button>
      <ExpandTrack open={open} id={contentId}>
        {visited && <div className="agnes-settings-expand-body">{children}</div>}
      </ExpandTrack>
    </div>
  )
}
