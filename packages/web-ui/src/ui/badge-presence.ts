import { useLayoutEffect, useRef, useState } from 'react'
import { useReducedMotion } from './overlay.js'

/** Keep the former count visual for its fade, while removing its accessible content immediately. */
export function useBadgePresence(count: number) {
  const reduced = useReducedMotion()
  const previous = useRef(0)
  const [, redraw] = useState(0)
  useLayoutEffect(() => {
    if (count > 0 || reduced) {
      previous.current = count
      return
    }
    if (!previous.current) return
    const timer = setTimeout(() => {
      previous.current = 0
      redraw((revision) => revision + 1)
    }, 120)
    return () => clearTimeout(timer)
  }, [count, reduced])
  return { value: count > 0 || reduced ? count : previous.current, leaving: count <= 0 }
}
