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
    const drawer = narrow.matches
    const layout = drawer ? 'drawer' : 'docked'
    if (document.body.dataset.sidebarLayout !== layout) document.body.dataset.sidebarLayout = layout
    const visible = drawer
      ? document.body.classList.contains('sidebar-open')
      : !document.body.classList.contains('sidebar-collapsed')
    toggle.setAttribute('aria-expanded', String(visible))
    toggle.setAttribute('aria-label', visible ? tr('shell.collapseNav') : tr('shell.openNav'))
    const sidebar = document.querySelector<HTMLElement>('.sidebar')
    // Remove hidden navigation from the keyboard tree, including during desktop motion.
    if (sidebar) sidebar.inert = !visible
    const main = document.querySelector('main')
    if (main) main.inert = drawer && visible
  }
  const focusToggle = (): void => {
    const target =
      document.body.dataset.aghActiveBackend === 'cloud'
        ? (document.querySelector<HTMLButtonElement>('.backend-cloud-menu') ?? toggle)
        : toggle
    target.focus({ preventScroll: true })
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
    focusToggle()
    if (readingTop !== undefined) {
      const value = transcript()
      if (value) value.scrollTop = readingTop
      readingTop = undefined
    }
  }
  const onToggle = () => {
    const drawer = narrow.matches
    if (drawer && !document.body.classList.contains('sidebar-open')) readingTop = transcript()?.scrollTop
    const commit = () => {
      document.body.classList.toggle(drawer ? 'sidebar-open' : 'sidebar-collapsed')
      sync()
    }
    if (drawer) commit()
    else motion.toggle(commit)
    const openedDrawer = drawer && document.body.classList.contains('sidebar-open')
    const openedCloudDocked =
      !drawer &&
      document.body.dataset.aghActiveBackend === 'cloud' &&
      !document.body.classList.contains('sidebar-collapsed')
    if (openedDrawer || openedCloudDocked) closeButton.focus({ preventScroll: true })
  }
  const onDismiss = () => {
    if (narrow.matches) return dismiss()
    onToggle()
    if (document.body.classList.contains('sidebar-collapsed')) focusToggle()
  }
  const onMediaChange = () => {
    motion.stop()
    const hadSidebarFocus = document.querySelector('.sidebar:focus-within') !== null
    close()
    if (hadSidebarFocus && toggle.getAttribute('aria-expanded') === 'false') {
      focusToggle()
    }
  }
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
    resizeHandle && document.documentElement.dataset.aghDesktopChrome === 'mac'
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
