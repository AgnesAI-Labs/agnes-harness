const WIDTH_PROPERTY = '--agh-desktop-sidebar-width'
const STORAGE_KEY = 'agnes.navigation.width.v1'

export function restoreNavigationWidth(root: HTMLElement, storage: Pick<Storage, 'getItem'>): void {
  let saved: number
  try {
    saved = parseFloat(storage.getItem(STORAGE_KEY) ?? '')
  } catch {
    // Storage may be readable while individual keys are blocked.
    return
  }
  if (Number.isFinite(saved)) {
    root.style.setProperty(`${WIDTH_PROPERTY}-saved`, `${Math.round(saved)}px`)
  }
}

export function bindNavigationResize(
  handle: HTMLElement,
  setCollapsed: (collapsed: boolean) => void,
): () => void {
  const root = document.documentElement
  const style = getComputedStyle(root)
  const minimum = parseFloat(style.getPropertyValue(`${WIDTH_PROPERTY}-min`))
  const maximum = parseFloat(style.getPropertyValue(`${WIDTH_PROPERTY}-max`))
  const initial = parseFloat(style.getPropertyValue(`${WIDTH_PROPERTY}-default`))
  const step = parseFloat(style.getPropertyValue('--s8'))
  if (![minimum, maximum, initial, step].every(Number.isFinite)) return () => {}
  let width = initial
  let drag: { pointer: number; x: number; width: number } | undefined
  let frame: number | undefined
  let pendingX: number | undefined

  const update = (value: number) => {
    width = Math.round(Math.min(maximum, Math.max(minimum, value)))
    document.body.style.setProperty(WIDTH_PROPERTY, `${width}px`)
    handle.setAttribute('aria-valuenow', String(width))
  }
  const save = () => {
    try {
      localStorage.setItem(STORAGE_KEY, String(width))
    } catch {
      // The active window still retains the selected width.
    }
  }
  let saved = NaN
  try {
    saved = parseFloat(localStorage.getItem(STORAGE_KEY) ?? '')
  } catch {
    // Use the default when storage is unavailable.
  }
  const active = parseFloat(document.body.style.getPropertyValue(WIDTH_PROPERTY))
  handle.setAttribute('aria-valuemin', String(minimum))
  handle.setAttribute('aria-valuemax', String(maximum))
  update(Number.isFinite(active) ? active : Number.isFinite(saved) ? saved : initial)

  const flush = () => {
    if (frame !== undefined) window.cancelAnimationFrame(frame)
    frame = undefined
    if (!drag || pendingX === undefined) return
    const requestedWidth = drag.width + pendingX - drag.x
    pendingX = undefined
    const collapsed = requestedWidth < Math.round(drag.width / 2)
    setCollapsed(collapsed)
    if (!collapsed) update(requestedWidth)
  }
  const finish = () => {
    if (!drag) return
    flush()
    const { pointer } = drag
    drag = undefined
    if (root.hasPointerCapture?.(pointer)) root.releasePointerCapture(pointer)
    root.classList.remove('navigation-resizing')
    save()
  }
  const start = (event: PointerEvent) => {
    if (event.button !== 0 || drag) return
    event.preventDefault()
    drag = { pointer: event.pointerId, x: event.clientX, width }
    // Capture on the root so the gesture can continue when the sidebar becomes hidden.
    root.setPointerCapture?.(event.pointerId)
    root.classList.add('navigation-resizing')
  }
  const move = (event: PointerEvent) => {
    if (event.pointerId !== drag?.pointer) return
    pendingX = event.clientX
    frame ??= window.requestAnimationFrame(flush)
  }
  const end = (event: PointerEvent) => {
    if (event.pointerId !== drag?.pointer) return
    if (event.type === 'pointerup') pendingX = event.clientX
    finish()
  }
  const resizeFromKey = (event: KeyboardEvent) => {
    const widths: Record<string, number> = {
      ArrowLeft: width - step,
      ArrowRight: width + step,
      Home: minimum,
      End: maximum,
    }
    const next = widths[event.key]
    if (typeof next !== 'number') return
    event.preventDefault()
    event.stopPropagation()
    update(next)
    save()
  }

  const listeners = new AbortController()
  const { signal } = listeners
  handle.addEventListener('pointerdown', start, { signal })
  handle.addEventListener('keydown', resizeFromKey, { signal })
  window.addEventListener('pointermove', move, { signal })
  window.addEventListener('pointerup', end, { signal })
  window.addEventListener('pointercancel', end, { signal })
  window.addEventListener('blur', finish, { signal })
  window.addEventListener('resize', finish, { signal })
  root.addEventListener('lostpointercapture', end, { signal })
  return () => {
    listeners.abort()
    pendingX = undefined
    finish()
  }
}
