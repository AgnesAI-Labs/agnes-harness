import { type PointerEvent as ReactPointerEvent, useLayoutEffect, useRef, useState } from 'react'
import { clampBottomHeight, clampRightWidth, maxBottomHeight } from './dock-size.js'

type Edge = 'right' | 'bottom'

export function useDockResize(
  rightMax: number,
  commit: (edge: Edge, size: number, unmount: boolean) => void,
) {
  const [preview, setPreview] = useState<{ edge: Edge; size: number }>()
  const active = useRef<((unmount: boolean) => void) | undefined>(undefined)
  useLayoutEffect(() => () => active.current?.(true), [])

  const clamp = (edge: Edge, size: number) =>
    edge === 'right'
      ? clampRightWidth(size, rightMax)
      : clampBottomHeight(size, maxBottomHeight(window.innerHeight))

  const beginDrag = (event: ReactPointerEvent<HTMLHRElement>, edge: Edge, start: number) => {
    event.preventDefault()
    if (active.current) return
    const { currentTarget: element, pointerId } = event
    element.setPointerCapture(pointerId)
    element.dataset.dragging = 'true'
    const axis = edge === 'right' ? 'clientX' : 'clientY'
    const origin = event[axis]
    let latest = start
    let shown = start
    let frame: number | undefined
    const move = (next: PointerEvent) => {
      if (next.pointerId !== pointerId) return
      // Keep the original anchor even when the pointer moves beyond a limit.
      latest = clamp(edge, start + origin - next[axis])
      if (frame !== undefined || latest === shown) return
      frame = requestAnimationFrame(() => {
        frame = undefined
        if (active.current !== finish || latest === shown) return
        shown = latest
        setPreview({ edge, size: shown })
      })
    }
    const end = (event: PointerEvent) => {
      if (event.pointerId === pointerId) finish(false)
    }
    const hide = () => finish(false)
    const finish = (unmount: boolean) => {
      if (active.current !== finish) return
      active.current = undefined
      if (frame !== undefined) cancelAnimationFrame(frame)
      delete element.dataset.dragging
      element.removeEventListener('pointermove', move)
      element.removeEventListener('pointerup', end)
      element.removeEventListener('pointercancel', end)
      element.removeEventListener('lostpointercapture', end)
      window.removeEventListener('pagehide', hide)
      if (element.hasPointerCapture?.(pointerId)) element.releasePointerCapture(pointerId)
      if (!unmount) setPreview(undefined)
      if (latest !== start) commit(edge, latest, unmount)
    }
    active.current = finish
    element.addEventListener('pointermove', move)
    element.addEventListener('pointerup', end)
    element.addEventListener('pointercancel', end)
    element.addEventListener('lostpointercapture', end)
    window.addEventListener('pagehide', hide)
  }

  return {
    preview,
    beginDrag,
    resizeTo: (edge: Edge, size: number) => commit(edge, clamp(edge, size), false),
  }
}
