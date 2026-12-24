import { randomUUID } from 'node:crypto'
import { closeSync, constants, type FSWatcher, fstatSync, openSync, readFileSync, watch } from 'node:fs'
import { join } from 'node:path'
import type { Connection, FeedbackControl, Lease } from '@agnes/cua-contract'

const preference = 'desktop-control-prefs.json'

// Read only the Desktop-owned preference. An invalid file cannot turn on
// feedback. It has no bearing on application grants or lease validity.
function animation(home: string) {
  let fd: number | undefined
  try {
    fd = openSync(join(home, preference), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const info = fstatSync(fd)
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      info.uid !== process.getuid?.() ||
      info.mode & 0o7077 ||
      info.size > 1024
    )
      return false
    return JSON.parse(readFileSync(fd, 'utf8'))?.animations === true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

// App mode can retain several connections for a single Core turn. Only
// its most recently selected connection should watch and renew feedback.
const turns = new WeakMap<AbortSignal, () => void>()

// Only the Host can start this on an active turn. Do not run this timer
// from connection liveness or infer a turn from the latest tool invocation.
export function macFeedback(home: string, connection: Pick<Connection, 'feedback'>) {
  let active: { lease: Lease; signal: AbortSignal; ready: Promise<void>; finish(): void } | undefined
  function end() {
    active?.finish()
  }
  async function begin(lease: Lease, signal: AbortSignal) {
    // A cancelled caller can arrive after a new turn has taken ownership.
    if (!connection.feedback || signal.aborted) return
    if (
      active?.signal === signal &&
      active.lease.connection === lease.connection &&
      active.lease.id === lease.id &&
      active.lease.epoch === lease.epoch &&
      active.lease.ttlMs === lease.ttlMs
    )
      return active.ready
    end()
    turns.get(signal)?.()
    const turn = randomUUID()
    let watcher: FSWatcher | undefined
    let timer: NodeJS.Timeout | undefined
    let release!: () => void
    const ready = new Promise<void>((resolve) => {
      release = resolve
    })
    let enabled = animation(home)
    let sending = false

    function finish() {
      if (active?.finish !== finish) return
      active = undefined
      if (turns.get(signal) === finish) turns.delete(signal)
      signal.removeEventListener('abort', finish)
      clearInterval(timer)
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
      void send({ method: 'feedback.preference', turn, animation: next })
    }
    active = { lease, signal, ready, finish }
    turns.set(signal, finish)
    signal.addEventListener('abort', finish, { once: true })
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
    let ticks = 0
    refresh()
    timer = setInterval(() => {
      refresh()
      if (++ticks % 5 !== 0 || sending || active?.finish !== finish) return
      sending = true
      void send({ method: 'feedback.keepAlive', turn }).finally(() => {
        sending = false
      })
    }, 50)
    timer.unref()
  }
  return { begin, end }
}
