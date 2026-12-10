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
function prepareExit(overlay: HTMLDivElement, parts: readonly HTMLElement[], scroller?: HTMLElement) {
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
    // Cloning keeps a control's typed value; a discarded secret draft must leave with the real view.
    for (const secret of copy.querySelectorAll<HTMLInputElement>('input[type="password"]')) secret.value = ''
    copy.style.insetInlineStart = `${box.left - origin.left}px`
    copy.style.insetBlockStart = `${box.top - origin.top}px`
    copy.style.inlineSize = `${box.width}px`
    copy.style.blockSize = `${box.height}px`
    fragment.append(copy)
    if (scroll) scrolled.push({ copy, top: scroll })
  }
  const clip =
    bounds && origin.width && origin.height
      ? `inset(${Math.max(0, bounds.top - origin.top)}px 0 ${Math.max(0, origin.bottom - bounds.bottom)}px)`
      : ''
  return () => {
    if (clip) overlay.style.clipPath = clip
    else overlay.style.removeProperty('clip-path')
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
    showExit: (() => () => void) | undefined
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
      showExit:
        animate && exit.current && direction === 'back' && parts.length
          ? prepareExit(exit.current, parts, scroller)
          : undefined,
    }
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
    // Mount the presentation copy after the new view's scroll restoration so it is not
    // included in that synchronous layout. Both views still start in the same paint.
    clearExit.current = next.showExit?.()
  })
  useLayoutEffect(() => () => clearExit.current?.(), [])
  return { frame, exit, beforeChange }
}
