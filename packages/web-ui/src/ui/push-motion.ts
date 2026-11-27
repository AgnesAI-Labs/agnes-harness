import { useCallback, useLayoutEffect, useRef } from 'react'

function surfaces(frame: HTMLElement): HTMLElement[] {
  return [...frame.querySelectorAll<HTMLElement>(':scope > [data-push-surface]:not([hidden])')].flatMap(
    (part) =>
      (part.dataset.pushSurface || getComputedStyle(part).display) === 'contents'
        ? [...part.children].filter((child): child is HTMLElement => child instanceof HTMLElement)
        : [part],
  )
}

function scrollerFor(element: HTMLElement): HTMLElement | undefined {
  for (let node: HTMLElement | null = element; node; node = node.parentElement) {
    if (/(auto|scroll)/.test(getComputedStyle(node).overflowY)) return node
  }
  return undefined
}

/** Snapshot only the old view's presentation. Its real controls and subscriptions leave with React. */
function showExit(overlay: HTMLDivElement, parts: readonly HTMLElement[], scroller?: HTMLElement) {
  const origin = overlay.parentElement?.getBoundingClientRect()
  if (!origin) return
  const bounds = scroller?.getBoundingClientRect()
  // Measure the live view and the fixed positioning layer before inserting any copy.
  const views = parts.map((part) => ({ part, box: part.getBoundingClientRect(), scroll: part.scrollTop }))
  const fragment = overlay.ownerDocument.createDocumentFragment()
  const scrolled: { copy: HTMLElement; top: number }[] = []
  for (const { part, box, scroll } of views) {
    if (!box.width || !box.height) continue
    const copy = part.cloneNode(true) as HTMLElement
    copy.classList.add('agh-push-exit-part')
    for (const nested of copy.querySelectorAll('iframe, object, embed, dialog, video, audio, script, style'))
      nested.remove()
    for (const node of [
      copy,
      ...copy.querySelectorAll('[id], [data-testid], [name], [form], [data-push-arrive]'),
    ]) {
      for (const attribute of ['id', 'data-testid', 'name', 'form', 'data-push-arrive'])
        node.removeAttribute(attribute)
    }
    copy.style.insetInlineStart = `${box.left - origin.left}px`
    copy.style.insetBlockStart = `${box.top - origin.top}px`
    copy.style.inlineSize = `${box.width}px`
    copy.style.blockSize = `${box.height}px`
    fragment.append(copy)
    if (scroll) scrolled.push({ copy, top: scroll })
  }
  if (bounds && origin.width && origin.height) {
    const top = Math.max(0, bounds.top - origin.top)
    const bottom = Math.max(0, origin.bottom - bounds.bottom)
    overlay.style.clipPath = `inset(${top}px 0 ${bottom}px)`
  } else overlay.style.removeProperty('clip-path')
  overlay.inert = true
  overlay.replaceChildren(fragment)
  overlay.hidden = false
  for (const { copy, top } of scrolled) copy.scrollTop = top
  const clear = () => {
    clearTimeout(timer)
    overlay.removeEventListener('animationend', onEnd)
    overlay.hidden = true
    overlay.replaceChildren()
  }
  const onEnd = (event: AnimationEvent) => {
    if (event.target === overlay) clear()
  }
  const timer = setTimeout(clear, 220)
  overlay.addEventListener('animationend', onEnd)
  return clear
}

export function usePushMotion() {
  const frame = useRef<HTMLDivElement>(null)
  const saved = useRef(new Map<string, number>())
  const exit = useRef<HTMLDivElement>(null)
  const clearExit = useRef<() => void>()
  const arriving = useRef<HTMLElement[]>([])
  const pending = useRef<{
    direction: 'back' | 'forward'
    scroll: number
    departing: HTMLElement | undefined
    animate: boolean
  }>()
  const beforeChange = useCallback((from: readonly string[], to: readonly string[]) => {
    const host = frame.current
    if (!host?.isConnected || host.closest('[hidden], dialog:not([open])')) return
    clearExit.current?.()
    clearExit.current = undefined
    const parts = surfaces(host)
    const scroller = scrollerFor(parts.at(-1) ?? host)
    if (scroller) saved.current.set(JSON.stringify(from), scroller.scrollTop)
    const direction = to.length < from.length ? 'back' : 'forward'
    const animate = !window.matchMedia('(prefers-reduced-motion: reduce)').matches
    pending.current = {
      direction,
      scroll: saved.current.get(JSON.stringify(to)) ?? 0,
      departing: scroller,
      animate,
    }
    if (animate && exit.current && direction === 'back' && parts.length)
      clearExit.current = showExit(exit.current, parts, scroller)
    for (const part of arriving.current) part.removeAttribute('data-push-arrive')
  }, [])
  useLayoutEffect(() => {
    const host = frame.current
    const next = pending.current
    if (!host || !next) return
    pending.current = undefined
    const parts = surfaces(host)
    // A new scrollport starts at zero. A shared scrollport may still hold the departing offset.
    if (next.scroll || (next.departing?.isConnected && !next.departing.closest('[hidden]'))) {
      const scroller = scrollerFor(parts.at(-1) ?? host)
      if (scroller) scroller.scrollTop = next.scroll
    }
    if (!next.animate) return
    arriving.current = parts
    for (const part of parts) part.dataset.pushArrive = next.direction
  })
  useLayoutEffect(() => () => clearExit.current?.(), [])
  return { frame, exit, beforeChange }
}
