export type UsageSlot = <T>(work: () => Promise<T>) => Promise<T>
export interface UsageHomeScheduler {
  run<T>(key: string, signal: AbortSignal, work: () => Promise<T>): Promise<T>
  /** The session work key remains reserved through backoff; only individual batches take slots. */
  session<T>(key: string, signal: AbortSignal, work: (slot: UsageSlot) => Promise<T>): Promise<T>
}
type Waiting = { start(): void; cancel(): void }
/** One home usage channel, two slots and at most 1024 live session work keys. */
export function createUsageHomeScheduler(): UsageHomeScheduler {
  const keys = new Set<string>(),
    waiting: Waiting[] = []
  let active = 0
  const pump = () => {
    while (active < 2 && waiting.length) waiting.shift()?.start()
  }
  const schedule = <T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> =>
    new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(Error('usageDeliveryStopped'))
        return
      }
      const finish = () => {
        active--
        pump()
      }
      const entry: Waiting = {
        start() {
          active++
          signal.removeEventListener('abort', entry.cancel)
          Promise.resolve()
            .then(() => {
              if (signal.aborted) throw Error('usageDeliveryStopped')
              return work()
            })
            .then(
              (value) => {
                finish()
                resolve(value)
              },
              (error) => {
                finish()
                reject(error)
              },
            )
        },
        cancel() {
          const at = waiting.indexOf(entry)
          if (at < 0) return
          waiting.splice(at, 1)
          signal.removeEventListener('abort', entry.cancel)
          reject(Error('usageDeliveryStopped'))
        },
      }
      waiting.push(entry)
      signal.addEventListener('abort', entry.cancel, { once: true })
      pump()
    })
  const session = async <T>(
    key: string,
    signal: AbortSignal,
    work: (slot: UsageSlot) => Promise<T>,
  ): Promise<T> => {
    if (signal.aborted) throw Error('usageDeliveryStopped')
    if (!key || key.length > 512 || keys.has(key) || keys.size >= 1024) throw Error('usageDeliveryBusy')
    keys.add(key)
    let running: Promise<unknown> | undefined,
      closed = false
    const slot: UsageSlot = (operation) => {
      if (closed || running) return Promise.reject(Error('usageDeliveryBusy'))
      const pending = schedule(signal, operation)
      running = pending
      return pending.finally(() => {
        if (running === pending) running = undefined
      })
    }
    try {
      return await work(slot)
    } finally {
      closed = true
      await running?.catch(() => undefined)
      keys.delete(key)
    }
  }
  return { session, run: (key, signal, work) => session(key, signal, (slot) => slot(work)) }
}
