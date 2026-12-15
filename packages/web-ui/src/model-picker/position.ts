const edge = 12
const gap = 4

/** Measure the complete surface, including padding. Desktop chrome occupies part of the viewport. */
export function trackModelMenu(anchor: HTMLElement, menu: HTMLElement, composer: boolean) {
  const doc = anchor.ownerDocument
  const win = doc.defaultView ?? window
  const viewport = win.visualViewport
  const caption = doc.getElementById('agh-desktop-chrome')
  let frame = 0
  function place() {
    frame = 0
    const rect = anchor.getBoundingClientRect()
    const x = viewport?.offsetLeft ?? 0
    const y = viewport?.offsetTop ?? 0
    const width = viewport?.width || win.innerWidth
    const height = viewport?.height || win.innerHeight
    const top = Math.max(y, caption?.getBoundingClientRect().bottom ?? 0) + edge
    const bottom = y + height - edge
    const above = rect.top - gap - top
    const below = bottom - rect.bottom - gap
    const up = composer ? above >= 320 || above >= below : below < 280 && above > below
    // If neither side fits the search and a few rows, let the surface overlap the trigger.
    const full = Math.max(above, below) < 180
    const room = Math.max(0, Math.floor(Math.min(bottom - top, full ? Infinity : up ? above : below)))
    menu.style.setProperty('--model-picker-room', `${room}px`)
    menu.style.maxWidth = `${Math.max(0, width - 2 * edge)}px`
    menu.dataset.compact = String(room < 310)
    const size = menu.getBoundingClientRect()
    const left = composer ? rect.right - size.width : rect.left
    const start = up ? rect.top - gap - size.height : rect.bottom + gap
    menu.style.left = `${Math.max(x + edge, Math.min(left, x + width - edge - size.width))}px`
    menu.style.top = `${Math.max(top, Math.min(start, bottom - size.height))}px`
  }
  function schedule(event?: Event) {
    if (event?.composedPath().includes(menu)) return
    if (!frame) frame = win.requestAnimationFrame(place)
  }
  place()
  const observer =
    typeof win.ResizeObserver === 'function' ? new win.ResizeObserver(() => schedule()) : undefined
  observer?.observe(anchor)
  observer?.observe(menu)
  if (caption) observer?.observe(caption)
  win.addEventListener('resize', schedule)
  doc.addEventListener('scroll', schedule, true)
  viewport?.addEventListener('resize', schedule)
  viewport?.addEventListener('scroll', schedule)
  return () => {
    observer?.disconnect()
    if (frame) win.cancelAnimationFrame(frame)
    win.removeEventListener('resize', schedule)
    doc.removeEventListener('scroll', schedule, true)
    viewport?.removeEventListener('resize', schedule)
    viewport?.removeEventListener('scroll', schedule)
  }
}
