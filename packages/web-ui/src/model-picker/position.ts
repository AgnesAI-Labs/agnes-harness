const edge = 12
const gap = 4
const fieldMaxWidth = 360
const minRoom = 180

/** Measure the complete surface, including padding. Desktop chrome occupies part of the viewport. */
export function trackModelMenu(anchor: HTMLElement, menu: HTMLElement, composer: boolean) {
  const doc = anchor.ownerDocument
  const win = doc.defaultView ?? window
  const viewport = win.visualViewport
  const caption = doc.getElementById('agh-desktop-chrome')
  const dialog = composer ? null : anchor.closest('dialog[open], [role="dialog"]:not([popover])')
  let preferredWidth = 0
  let frame = 0
  function place() {
    frame = 0
    const rect = anchor.getBoundingClientRect()
    const x = viewport?.offsetLeft ?? 0
    const y = viewport?.offsetTop ?? 0
    const width = viewport?.width || win.innerWidth
    const height = viewport?.height || win.innerHeight
    const bounds = dialog?.getBoundingClientRect()
    const left = Math.max(x, bounds?.left ?? x) + edge
    const right = Math.min(x + width, bounds?.right ?? x + width) - edge
    const ceiling = Math.max(y, caption?.getBoundingClientRect().bottom ?? 0) + edge
    const floor = y + height - edge
    // A small form dialog may not even fit the search field and a few options.
    const dialogTop = bounds ? Math.max(ceiling, bounds.top + edge) : ceiling
    const dialogBottom = bounds ? Math.min(floor, bounds.bottom - edge) : floor
    const useDialog = dialogBottom - dialogTop >= minRoom
    const top = useDialog ? dialogTop : ceiling
    const bottom = useDialog ? dialogBottom : floor
    const above = rect.top - gap - top
    const below = bottom - rect.bottom - gap
    const up = composer ? above >= 320 || above >= below : below < 280 && above > below
    // If neither side fits the search and a few rows, let the surface overlap the trigger.
    const full = Math.max(above, below) < minRoom
    const room = Math.max(0, Math.floor(Math.min(bottom - top, full ? Infinity : up ? above : below)))
    menu.style.setProperty('--model-picker-room', `${room}px`)
    const limit = Math.max(0, Math.min(right - left, composer ? Infinity : fieldMaxWidth))
    menu.style.maxWidth = `${limit}px`
    if (!composer) menu.style.minWidth = `${Math.min(limit, Math.max(rect.width, preferredWidth))}px`
    menu.dataset.compact = String(room < 310)
    const size = menu.getBoundingClientRect()
    // Keep the search box still when filtering removes the widest label.
    if (!composer && size.width > rect.width) preferredWidth = Math.max(preferredWidth, size.width)
    const alignRight = composer || rect.left + size.width > right
    const startX = alignRight ? rect.right - size.width : rect.left
    const start = up ? rect.top - gap - size.height : rect.bottom + gap
    menu.style.left = `${Math.max(left, Math.min(startX, right - size.width))}px`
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
  if (dialog) observer?.observe(dialog)
  if (caption) observer?.observe(caption)
  win.addEventListener('resize', schedule)
  if (composer) doc.addEventListener('scroll', schedule, true)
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
