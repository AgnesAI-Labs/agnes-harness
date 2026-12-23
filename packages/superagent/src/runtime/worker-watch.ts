import type { ExecutorHost } from './executor.js'
import type { SessionHandle } from './sessions.js'

export type LedgerEvent = { type: string; data?: unknown }

interface WorkerWatch {
  session: SessionHandle
  /** Settles when the initial subscription settles or this watcher is stopped. */
  ready: Promise<void>
  stop(): void
}

/** Keeps one filtered reader per worker. A load can return the same SDK handle under a new promise. */
export class WorkerWatches {
  private readonly entries = new Map<string, WorkerWatch>()
  private readonly stopped = new AbortController()
  private readonly lifetime: AbortSignal

  constructor(
    private readonly host: Pick<ExecutorHost, 'sessions' | 'lifetime' | 'closing'>,
    private readonly onRunning: (sessionId: string) => void,
    private readonly observe: (sessionId: string, ticketId: string, event: LedgerEvent) => void,
    private readonly background: (work: Promise<void>) => Promise<void>,
  ) {
    this.lifetime = AbortSignal.any([host.lifetime, this.stopped.signal])
  }

  private active(): boolean {
    return !this.lifetime.aborted && !this.host.closing()
  }

  async watch(sessionId: string, ticketId: string): Promise<WorkerWatch | undefined> {
    if (!this.active()) return
    const { sessions } = this.host
    try {
      const loading = sessions.handle(sessionId)
      const session = await until(loading, this.lifetime)
      if (session) return this.watchLoaded(sessionId, ticketId, session, loading)
    } catch (error) {
      await this.background(Promise.reject(error))
    }
  }

  /** With a head already read, install the iterator before the caller dispatches a worker command. */
  watchLoaded(
    sessionId: string,
    ticketId: string,
    session: SessionHandle,
    handle: Promise<SessionHandle>,
    running?: boolean,
  ): WorkerWatch | undefined {
    if (!this.active() || this.host.sessions.currentHandle(sessionId) !== handle) return
    const watching = this.entries.get(sessionId)
    if (watching?.session === session) return watching
    this.forget(sessionId)
    const watch = this.open(sessionId, ticketId, session, handle, running)
    this.entries.set(sessionId, watch)
    return watch
  }

  /** Waits for the watch already started, following a replacement if one has taken over. */
  async settle(sessionId: string, ticketId: string): Promise<void> {
    let watch = await this.watch(sessionId, ticketId)
    while (watch) {
      await watch.ready
      const current = this.entries.get(sessionId)
      if (current === watch) return
      watch = current
    }
  }

  forget(sessionId: string): void {
    this.entries.get(sessionId)?.stop()
    this.entries.delete(sessionId)
  }

  stop(): void {
    this.stopped.abort()
    this.entries.clear()
  }

  private open(
    sessionId: string,
    ticketId: string,
    session: SessionHandle,
    handle: Promise<SessionHandle>,
    running: boolean | undefined,
  ): WorkerWatch {
    const { sessions } = this.host
    const stopped = new AbortController()
    const signal = AbortSignal.any([this.lifetime, stopped.signal])
    const active = () => !signal.aborted && this.active()
    let iterator: AsyncIterator<LedgerEvent> | undefined
    let returning: Promise<IteratorResult<LedgerEvent> | undefined> | undefined
    const close = () => {
      if (!iterator || returning) return
      returning = (async () => iterator?.return?.())()
      // The reader reports a failing return through its background work.
      void returning.catch(() => {})
    }
    signal.addEventListener('abort', close, { once: true })
    const subscribe = async () => {
      let wasRunning = running
      let observed = handle
      if (wasRunning === undefined) {
        const state = await until(sessions.state(sessionId), signal)
        if (!state || !active()) return
        const loading = sessions.currentHandle(sessionId)
        if (!loading || (loading !== handle && (await until(loading, signal)) !== session)) return
        observed = loading
        wasRunning = state.running
      }
      if (!active() || sessions.currentHandle(sessionId) !== observed) return
      if (wasRunning) this.onRunning(sessionId)
      iterator = session.events({ types: ['turn/start', 'turn/end', 'user/message'] })[Symbol.asyncIterator]()
      // Join in the same stack so the SDK shares the filtered subscription just started by this iterator.
      return session.joinEventStream?.()
    }
    const opened = until(subscribe(), signal)
    const watch = {
      session,
      // The reader reports failures independently so recovery can still check every session.
      ready: opened.then(
        () => {},
        () => {},
      ),
      stop: () => stopped.abort(),
    }
    void this.background(
      opened
        .then(async () => {
          while (iterator && active()) {
            const next = await until(iterator.next(), signal)
            if (!next || next.done || !active()) return
            this.observe(sessionId, ticketId, next.value)
          }
        })
        .finally(() => {
          signal.removeEventListener('abort', close)
          if (this.entries.get(sessionId) === watch) this.entries.delete(sessionId)
          close()
          return returning
        }),
    )
    return watch
  }
}

/** `work`, or false once `signal` aborts first. */
export function until<T>(work: Promise<T>, signal?: AbortSignal): Promise<T | false> {
  if (signal?.aborted) {
    void work.catch(() => {})
    return Promise.resolve(false)
  }
  let stop!: () => void
  const stopped = new Promise<false>((resolve) => {
    stop = () => resolve(false)
  })
  signal?.addEventListener('abort', stop, { once: true })
  return Promise.race([work, stopped]).finally(() => signal?.removeEventListener('abort', stop))
}
