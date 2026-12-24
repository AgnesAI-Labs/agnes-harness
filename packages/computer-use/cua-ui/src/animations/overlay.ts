import type { Overlay, VisualCue } from '@agnes/cua-contract'
import { type AdmissionRules, checkAdmission, sameBinding, snapshotCue } from './admission.js'
import type { Marker, Renderer } from './renderer.js'
import { type Point, safeSegment, transform, validRect } from './transform.js'

export interface OverlayOptions extends AdmissionRules {
  renderer: Renderer
  /** Same monotonic millisecond clock as expiresAt. */
  now?: () => number
}

const durations = { pointer: 150, click: 300, border: 650, drag: 400 }

export function createOverlay(options: OverlayOptions): Overlay {
  const { renderer } = options
  const now = options.now ?? (() => performance.now())
  let timer: ReturnType<typeof setTimeout> | undefined
  let disposed = false
  let last: VisualCue | undefined
  let closed = false
  let path: { points: Point[]; fingerprint: string; until: number } | undefined
  let generation = 0
  let unsubscribe: (() => void) | undefined
  function reset() {
    const id = ++generation
    clearTimeout(timer)
    timer = undefined
    path = undefined
    try {
      renderer.clear()
    } catch {
      dispose()
    }
    return id
  }
  function stop() {
    closed = true
    reset()
  }
  function dispose() {
    if (disposed) return
    disposed = true
    stop()
    try {
      unsubscribe?.()
    } catch {
      /* Renderer teardown must still run. */
    }
    try {
      renderer.dispose?.()
    } catch {
      /* Never interrupt emergency stop. */
    }
  }
  try {
    unsubscribe = options.subscribe(() => {
      if (!disposed) stop()
    })
  } catch {
    dispose()
  }

  function show(candidate: VisualCue) {
    if (disposed) return
    try {
      const c = snapshotCue(candidate)
      if (!c) return
      const continued = last && sameBinding(last, c)
      if (continued && last && (closed || c.seq <= last.seq)) return
      if (c.kind === 'clear') {
        if (continued) stop()
        return
      }
      const before = generation
      const { display } = checkAdmission(options, c, now)
      // Reading the execution state may synchronously revoke the current action.
      if (generation !== before) return
      if (!display) {
        if (last && !checkAdmission(options, last, now).display) stop()
        return
      }
      const kind = c.kind
      const { viewport: view, reducedMotion, fingerprint, mac, time: start, expiresAt } = display
      const bounds = transform(c.bounds, view)
      const point = transform([c.bounds[0], c.bounds[1], 0, 0], view)
      const previous =
        continued && last?.kind === kind && path?.fingerprint === fingerprint && start < path.until
          ? path.points
          : []
      const id = reset()
      if (disposed || generation !== id) return
      closed = false
      last = c
      if (!bounds || !point) return
      const at: Point = [point[0], point[1]]
      const from = previous.at(-1) ?? at
      const isBox = reducedMotion || kind === 'border'
      if (isBox) {
        if (
          !validRect(bounds) ||
          !safeSegment([bounds[0], bounds[1]], [bounds[0] + bounds[2], bounds[1] + bounds[3]], view, 2)
        )
          return
      } else if (!safeSegment(from, at, view)) return
      const limit = mac ? { ...durations, pointer: 100, click: 200 } : durations
      const duration = Math.min(c.ttlMs, isBox ? limit.border : limit[kind], expiresAt - start)
      const points = kind === 'drag' ? [...previous.slice(-31), at] : [at]
      path = { points, fingerprint, until: start + duration }
      if (kind === 'drag' && !isBox && points.length === 1) {
        timer = setTimeout(reset, duration)
        return
      }
      const tick = () => {
        if (disposed || generation !== id) return
        try {
          const { display: active, disabled } = checkAdmission(options, c, now)
          if (generation !== id) return
          if (!active) return disabled ? stop() : reset()
          const { time } = active
          const elapsed = time - start
          const remainingMs = duration - elapsed
          if (active.fingerprint !== fingerprint || elapsed < 0 || !(remainingMs > 0)) return reset()
          const progress = elapsed / duration
          let marker: Marker
          if (isBox) marker = { kind: 'border', bounds }
          else if (kind === 'click') marker = { kind, at, radius: 4 + 16 * progress }
          else if (kind === 'drag') marker = { kind, points }
          else
            marker = {
              kind: 'pointer',
              at: [from[0] + (at[0] - from[0]) * progress, from[1] + (at[1] - from[1]) * progress],
            }
          renderer.draw({
            marker,
            opacity: isBox || kind === 'pointer' ? 1 : 1 - progress,
            remainingMs: Math.min(remainingMs, active.expiresAt - time),
          })
          if (id === generation) timer = setTimeout(tick, Math.min(16, remainingMs, active.expiresAt - time))
        } catch {
          dispose()
        }
      }
      tick()
    } catch {
      dispose()
    }
  }
  return {
    show,
    clear(leaseId, actionId) {
      if (!disposed && last?.leaseId === leaseId && last.actionId === actionId) stop()
    },
    dispose,
  }
}
