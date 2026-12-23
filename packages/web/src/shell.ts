import { tr } from '@agnes/web-foundation/locale-bridge'
import { createNavigationMotion } from './navigation-motion.js'
import { bindNavigationResize } from './navigation-resize.js'
import { cycleTaskFocus } from './workbench/focus.js'

const getButton = (id: string) => {
  const value = document.getElementById(id)
  if (!(value instanceof HTMLButtonElement)) throw new Error(`missing button#${id}`)
  return value
}

export function bindSidebar(narrow: MediaQueryList): { close(): void; dismiss(): void; dispose(): void } {
  // macOS keeps a docked sidebar when the window crosses the browser drawer breakpoint.
  const isMac = () => document.documentElement.dataset.aghDesktopChrome === 'mac'
  const isDrawer = () => narrow.matches && !isMac()
  const motion = createNavigationMotion()
  const toggle = getButton('sidebar-toggle')
  const closeButton = getButton('sidebar-close')
  const backdrop = getButton('sidebar-backdrop')
  let readingTop: number | undefined
  const transcript = (): HTMLElement | undefined => {
    const value = document.getElementById('transcript')
    return value instanceof HTMLElement ? value : undefined
  }
  const sync = (): void => {
    const drawer = isDrawer()
    const layout = drawer ? 'drawer' : 'docked'
    if (document.body.dataset.sidebarLayout !== layout) document.body.dataset.sidebarLayout = layout
    const visible = drawer
      ? document.body.classList.contains('sidebar-open')
      : !document.body.classList.contains('sidebar-collapsed')
    toggle.setAttribute('aria-expanded', String(visible))
    toggle.setAttribute('aria-label', visible ? tr('shell.collapseNav') : tr('shell.openNav'))
    const sidebar = document.querySelector<HTMLElement>('.sidebar')
    // A hidden sidebar leaves the keyboard tree. The browser's icon rail stays interactive.
    if (sidebar) sidebar.inert = (drawer || isMac()) && !visible
    const main = document.querySelector('main')
    if (main) main.inert = drawer && visible
  }
  const hide = (): void => {
    document.body.classList.remove('sidebar-open')
    sync()
  }
  const close = (): void => {
    hide()
    readingTop = undefined
  }
  const dismiss = (): void => {
    // Only an open drawer has anything to dismiss; a closed one must not take focus.
    if (!document.body.classList.contains('sidebar-open')) return
    hide()
    toggle.focus({ preventScroll: true })
    if (readingTop !== undefined) {
      const value = transcript()
      if (value) value.scrollTop = readingTop
      readingTop = undefined
    }
  }
  const onToggle = () => {
    const drawer = isDrawer()
    if (drawer && !document.body.classList.contains('sidebar-open')) readingTop = transcript()?.scrollTop
    const commit = () => {
      document.body.classList.toggle(drawer ? 'sidebar-open' : 'sidebar-collapsed')
      sync()
    }
    if (isMac()) motion.toggle(commit)
    else commit()
    if (drawer && document.body.classList.contains('sidebar-open')) closeButton.focus({ preventScroll: true })
  }
  const onDismiss = () => {
    if (isDrawer()) return dismiss()
    onToggle()
    if (document.body.classList.contains('sidebar-collapsed')) toggle.focus({ preventScroll: true })
  }
  const onMediaChange = () => sync()
  const onKeydown = (event: KeyboardEvent) => {
    cycleTaskFocus(event)
    if (
      !event.defaultPrevented &&
      !document.querySelector('dialog[open]') &&
      event.key === 'Escape' &&
      document.body.classList.contains('sidebar-open')
    ) {
      dismiss()
    }
  }
  toggle.addEventListener('click', onToggle)
  narrow.addEventListener('change', onMediaChange)
  closeButton.addEventListener('click', onDismiss)
  backdrop.addEventListener('click', onDismiss)
  document.addEventListener('keydown', onKeydown)
  window.addEventListener('agnes:locale-changed', sync)
  const resizeHandle = document.getElementById('navigation-resize')
  resizeHandle?.addEventListener('pointerdown', motion.stop)
  window.addEventListener('resize', motion.stop)
  const disposeResize =
    resizeHandle && isMac()
      ? bindNavigationResize(resizeHandle, (collapsed) => {
          const classes = document.body.classList
          if (classes.contains('sidebar-collapsed') === collapsed) return
          classes.toggle('sidebar-collapsed', collapsed)
          sync()
        })
      : undefined
  sync()
  return {
    close,
    dismiss,
    dispose() {
      motion.stop()
      resizeHandle?.removeEventListener('pointerdown', motion.stop)
      window.removeEventListener('resize', motion.stop)
      disposeResize?.()
      delete document.body.dataset.sidebarLayout
      toggle.removeEventListener('click', onToggle)
      narrow.removeEventListener('change', onMediaChange)
      closeButton.removeEventListener('click', onDismiss)
      backdrop.removeEventListener('click', onDismiss)
      document.removeEventListener('keydown', onKeydown)
      window.removeEventListener('agnes:locale-changed', sync)
    },
  }
}
