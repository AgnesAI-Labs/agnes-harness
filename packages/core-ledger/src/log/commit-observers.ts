import type { CoreError, Event } from '@agnes/core-common/types'

export class CommitObservers {
  private readonly observers = new Set<{
    types: ReadonlySet<string> | '*'
    notify: (events: Event[]) => void
  }>()

  add(types: readonly string[] | '*', notify: (events: Event[]) => void): () => void {
    const observer = { types: types === '*' ? types : new Set(types), notify }
    this.observers.add(observer)
    return () => {
      this.observers.delete(observer)
    }
  }
  publish(stamped: Event[]) {
    for (const observer of this.observers) {
      const { types } = observer
      const selected = types === '*' ? stamped : stamped.filter((event) => types.has(event.type))
      if (!selected.length) continue
      // An advisory observer must never turn a successful storage commit into an append failure.
      try {
        void Promise.resolve(observer.notify(structuredClone(selected))).catch(() => undefined)
      } catch {
        /* isolated advisory observer */
      }
    }
  }
  private readonly faultListeners = new Set<(e: CoreError) => void>()
  onFault(fn: (e: CoreError) => void, cause?: CoreError) {
    this.faultListeners.add(fn)

    if (cause)
      queueMicrotask(() => {
        if (this.faultListeners.delete(fn)) fn(cause)
      })
    return () => {
      this.faultListeners.delete(fn)
    }
  }
  fault(cause: CoreError) {
    const listeners = [...this.faultListeners]
    this.faultListeners.clear()
    for (const fn of listeners) {
      try {
        fn(cause)
      } catch {
        /* isolated advisory listener */
      }
    }
  }
  clear() {
    this.observers.clear()
    this.faultListeners.clear()
  }
}
