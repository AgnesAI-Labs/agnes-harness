import { randomUUID } from 'node:crypto'
import { closeSync, constants, type FSWatcher, openSync, readFileSync, watch } from 'node:fs'
import { join } from 'node:path'
import type { Connection, FeedbackControl, Lease, VisualFeedbackAction } from '@agnes/cua-contract'
import { type Animator, type AnimatorRequest, sharedAnimator } from './animator.js'
import { ownerFile, ownerFilesAvailable } from './desktop-files.js'

const preference = 'desktop-control-prefs.json'

// Read only the Desktop-owned preference. An invalid file cannot turn on
// feedback. It has no bearing on application grants or lease validity.
export function systemInputEnabled(home: string) {
  return preferenceEnabled(home, 'systemInput')
}
function animation(home: string) {
  return preferenceEnabled(home, 'animations')
}
function preferenceEnabled(home: string, key: 'animations' | 'systemInput') {
  let fd: number | undefined
  try {
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
    fd = openSync(join(home, preference), flags)
    if (ownerFile(fd).size > 1024) return false
    return JSON.parse(readFileSync(fd, 'utf8'))?.[key] === true
  } catch (error) {
    return key === 'animations' && (error as NodeJS.ErrnoException).code === 'ENOENT'
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

// App mode can retain several connections for a single Core turn. Only
// its most recently selected connection should watch and renew feedback.
const turns = new WeakMap<AbortSignal, () => void>()

// Only the Host can start this on an active turn. Do not run this timer
// from connection liveness or infer a turn from the latest tool invocation.
export function desktopFeedback(
  home: string,
  connection: Pick<Connection, 'feedback' | 'onVisual'>,
  animator: Pick<Animator, 'request'> = sharedAnimator(),
) {
  let active:
    | { lease: Lease; signal: AbortSignal; ready: Promise<void>; renew(): void; finish(): void }
    | undefined
  function end() {
    active?.finish()
  }
  function animate(request: AnimatorRequest) {
    void animator.request(request).catch(() => undefined)
  }
  async function begin(lease: Lease, signal: AbortSignal) {
    // A cancelled caller can arrive after a new turn has taken ownership.
    if (!connection.feedback || signal.aborted || !ownerFilesAvailable()) return
    if (
      active?.signal === signal &&
      active.lease.connection === lease.connection &&
      active.lease.id === lease.id &&
      active.lease.epoch === lease.epoch &&
      active.lease.ttlMs === lease.ttlMs
    ) {
      active.renew()
      return active.ready
    }
    end()
    turns.get(signal)?.()
    const turn = randomUUID()
    let watcher: FSWatcher | undefined
    let timer: NodeJS.Timeout | undefined
    let heartbeat: NodeJS.Timeout | undefined
    let release!: () => void
    const ready = new Promise<void>((resolve) => {
      release = resolve
    })
    let enabled = animation(home)
    let sending = false
    let stopVisual: (() => void) | undefined
    let drew = false

    function forwardVisual(event: VisualFeedbackAction) {
      if (active?.finish !== finish) return
      if (event.kind === 'clearAll') {
        drew = true
        animate({ method: 'clearAll' })
        return
      }
      if (event.owner !== turn) return
      if (event.kind === 'light') {
        drew = true
        animate({ method: 'light', owner: turn, window: event.window })
      } else if (event.kind === 'point') {
        if (!enabled) return
        drew = true
        animate({
          method: 'point',
          owner: turn,
          window: event.window,
          x: event.x,
          y: event.y,
          gesture: event.gesture,
          timeoutMs: 10000,
        })
      } else if (event.kind === 'clear' && drew) {
        animate({ method: 'clear', owner: turn })
      }
    }

    function finish() {
      if (active?.finish !== finish) return
      active = undefined
      if (turns.get(signal) === finish) turns.delete(signal)
      signal.removeEventListener('abort', finish)
      try {
        stopVisual?.()
      } catch {
        // Presentation cleanup must never block execution cleanup.
      }
      stopVisual = undefined
      if (drew) animate({ method: 'clear', owner: turn })
      clearInterval(timer)
      clearInterval(heartbeat)
      release()
      watcher?.close()
      void send({ method: 'turn.end', turn })
    }
    async function send(value: FeedbackControl) {
      try {
        await connection.feedback?.(lease, value)
      } catch {
        // Retire only this stream. Never retry input or roll back a preference.
        finish()
      }
    }
    function refresh() {
      if (active?.finish !== finish) return
      const next = animation(home)
      if (enabled === next) return
      enabled = next
      if (!next && drew) animate({ method: 'clearAll' })
      void send({ method: 'feedback.preference', turn, animation: next })
    }
    function renew() {
      // A busy tool can delay timers. Renew on entry as well as during
      // inference, without overlapping control requests or awaiting paint.
      if (!heartbeat || sending || active?.finish !== finish) return
      sending = true
      void send({ method: 'feedback.keepAlive', turn }).finally(() => {
        sending = false
      })
    }
    active = { lease, signal, ready, renew, finish }
    turns.set(signal, finish)
    signal.addEventListener('abort', finish, { once: true })
    try {
      stopVisual = connection.onVisual?.(forwardVisual)
    } catch {
      stopVisual = undefined
    }
    try {
      // Desktop replaces the file atomically, so track the directory.
      watcher = watch(home, { persistent: false }, (_, name) => {
        if (!name || name === preference) refresh()
      })
      watcher.on('error', finish)
    } catch {
      finish()
      return
    }
    // Control and work have independent queues. Order the first operation
    // after admission, never after drawing. A slow control lane loses the cue.
    timer = setTimeout(finish, 50)
    void send({ method: 'turn.begin', turn, animation: enabled }).then(release)
    await ready
    clearTimeout(timer)
    if (active?.finish !== finish) return
    // File events may be coalesced. Recheck within the disable budget.
    refresh()
    timer = setInterval(refresh, 50)
    timer.unref()
    // Counting five preference ticks accumulated every event-loop stall.
    // Leave room for a 500 ms stall within the native 650 ms deadline.
    heartbeat = setInterval(renew, 100)
    heartbeat.unref()
  }
  return { begin, end }
}
