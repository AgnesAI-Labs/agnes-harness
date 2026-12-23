import { addAbortListener } from 'node:events'

/** A Worker shares these slots across batches, including cancelled work still in I/O. */
export class WorkspaceBatchDirectorySlots {
  private active = 0
  private readonly waiting = new Set<() => void>()

  async run<T>(signal: AbortSignal, read: () => Promise<T>): Promise<T> {
    signal.throwIfAborted()
    if (this.active === 4) await this.wait(signal)
    else this.active++
    try {
      signal.throwIfAborted()
      return await read()
    } finally {
      const next = this.waiting.values().next().value
      if (next) next()
      else this.active--
    }
  }

  private wait(signal: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const ready = () => {
        this.waiting.delete(ready)
        abort[Symbol.dispose]()
        resolve()
      }
      const abort = addAbortListener(signal, () => {
        this.waiting.delete(ready)
        reject(signal.reason)
      })
      this.waiting.add(ready)
    })
  }
}
