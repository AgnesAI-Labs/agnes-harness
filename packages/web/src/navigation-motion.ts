const TIMING = { duration: 180, easing: 'cubic-bezier(0.32, 0.72, 0, 1)' }

/** Commit the final grid once, then keep the sidebar and the workbench edge together as they slide. */
export function createNavigationMotion() {
  let active: Animation[] | undefined
  const stop = () => {
    const previous = active
    active = undefined
    document.body.removeAttribute('data-sidebar-motion')
    for (const animation of previous ?? []) animation.cancel()
  }

  const toggle = (commit: () => void) => {
    const body = document.body
    const rail = body.querySelector<HTMLElement>('#app-root > .sidebar')
    const main = body.querySelector<HTMLElement>('#main-content')
    const canAnimate =
      document.documentElement.matches('[data-agh-desktop-chrome="mac"]:not(.navigation-resizing)') &&
      body.querySelector('#agh-desktop-chrome:not([hidden])') &&
      !document.hidden &&
      !window.matchMedia('(prefers-reduced-motion: reduce)').matches &&
      rail?.animate &&
      main?.animate &&
      main.getBoundingClientRect().width > 0
    if (!rail || !main || !canAnimate) {
      stop()
      commit()
      return
    }

    const before = main.getBoundingClientRect().left
    const railBefore = rail.getBoundingClientRect()
    stop()
    body.setAttribute('data-sidebar-motion', '')
    commit()

    const collapsed = body.classList.contains('sidebar-collapsed')
    const railAfter = rail.getBoundingClientRect()
    const offset = before - main.getBoundingClientRect().left
    const railStart = railBefore.width ? railBefore.left - railAfter.left : -railAfter.width
    const animations: Animation[] = []
    active = animations
    const move = (element: HTMLElement, from: number, to = 0) => {
      if (Math.abs(from - to) < 0.5) return
      animations.push(element.animate([{ translate: `${from}px 0` }, { translate: `${to}px 0` }], TIMING))
    }
    move(rail, railStart, collapsed ? -railAfter.width : 0)
    move(main, offset)
    // Keep the native caption toggle and the right-side controls at the window edges.
    for (const control of main.querySelectorAll<HTMLElement>(
      ':scope > .topbar-row .agh-tooltip-anchor:has(> #sidebar-toggle), :scope > .topbar-row > .session-tabs-bar',
    ))
      move(control, -offset)
    // The visible center of the conversation travels half the distance of its leading edge.
    for (const content of main.querySelectorAll<HTMLElement>(
      ':scope > .workbench-split > .conversation-shell:not([hidden]), :scope > #composer-mount, :scope > .empty-state-disclaimer',
    ))
      move(content, -offset / 2)

    const finish = () => {
      if (active === animations) stop()
    }
    void Promise.all(animations.map((animation) => animation.finished)).then(finish, finish)
  }
  return { toggle, stop }
}
