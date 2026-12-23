/** Coalesce repaint requests in the same turn and discard requests cancelled by teardown. */
export function createRenderScheduler(render: () => void) {
  let pending: (() => void) | undefined

  return {
    request(): void {
      if (pending) return
      const run = () => {
        // A cancelled callback can still run after a new request was queued.
        if (pending !== run) return
        pending = undefined
        render()
      }
      pending = run
      queueMicrotask(run)
    },
    cancel(): void {
      pending = undefined
    },
  }
}
