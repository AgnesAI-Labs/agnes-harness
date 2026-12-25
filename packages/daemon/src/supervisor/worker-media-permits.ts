import type { ChildProcess } from 'node:child_process'
import type { RequestFrame } from './frames.js'
import type { WorkerLink } from './worker-link.js'
import { isWorkerChildAlive } from './worker-process-exit.js'

export type MediaWorker = Readonly<{
  generation: number
  exited: AbortSignal
  hosts(key: string): boolean
  channel?(rootKey: string): object | undefined
}>

export type WorkerRequestHandler = (
  key: string,
  frame: RequestFrame,
  signal: AbortSignal,
  shared: boolean,
  media?: MediaWorker,
) => Promise<unknown>

type SharedSlot = {
  link?: WorkerLink | undefined
  generation: number
  child?: ChildProcess
  channels: ReadonlyMap<string, { readonly alive?: boolean }>
}

/** Only the authenticated, currently hosted generation can negotiate original reads. */
export function bindWorkerRequests(
  link: WorkerLink,
  current: () => SharedSlot | undefined,
  dispatch: WorkerRequestHandler,
) {
  let media: MediaWorker | undefined
  return async (frame: RequestFrame, signal: AbortSignal, shared: boolean) => {
    if (frame.method !== 'artifact-media-read') return dispatch(frame.sessionKey, frame, signal, shared)
    const hello = await link.hello
    const slot = current()
    if (!shared || slot?.link !== link || slot.generation !== hello.workerGeneration) return undefined
    if (hello.artifactMedia === 1 && !media) {
      const { child, generation } = slot
      if (!child || !isWorkerChildAlive(child)) return undefined
      // A socket closing does not prove that a native render has stopped.
      const exit = new AbortController()
      child.once('exit', () => exit.abort())
      media = {
        generation,
        exited: exit.signal,
        hosts: (key) => slot === current() && slot.link === link && slot.channels.has(key),
        channel: (rootKey) => {
          if (
            slot !== current() ||
            slot.link !== link ||
            slot.generation !== generation ||
            slot.child !== child ||
            !link.alive ||
            exit.signal.aborted ||
            !isWorkerChildAlive(child)
          )
            return
          const channel = slot.channels.get(rootKey)
          if (channel?.alive === true) return channel
        },
      }
    }
    return dispatch(frame.sessionKey, frame, signal, true, media)
  }
}

// After a session projection failure the link must still accept cleanup, never a new read.
export function isMediaRelease(frame: RequestFrame): boolean {
  const params = frame.params
  return (
    frame.method === 'artifact-media-read' &&
    !!params &&
    typeof params === 'object' &&
    !Array.isArray(params) &&
    Object.keys(params).length === 1 &&
    Object.hasOwn(params, 'release') &&
    typeof (params as { release: unknown }).release === 'string'
  )
}

type Owner = Pick<MediaWorker, 'generation' | 'exited'> & { sessionKey: string }
type Reply = Readonly<Record<string, unknown>> | undefined
type Read = (signal: AbortSignal) => Promise<Reply>
type Permit = {
  owner: Owner
  id: string
  start(): void
  cancel(): void
}

/** All originals reserve the large-image budget because dimensions are unknown at admission. */
export class WorkerMediaPermits {
  private readonly active = new Map<number, Permit>()
  private readonly waiting = new Set<Permit>()

  private find(owner: Owner, id: string) {
    return [this.active.get(owner.generation), ...this.waiting].find(
      (p) =>
        p?.id === id && p.owner.generation === owner.generation && p.owner.sessionKey === owner.sessionKey,
    )
  }

  release(owner: Owner, id: string): void {
    this.find(owner, id)?.cancel()
  }

  private admit(): void {
    for (const permit of this.waiting) {
      if (this.active.size >= 2) break
      if (this.active.has(permit.owner.generation)) continue
      this.waiting.delete(permit)
      this.active.set(permit.owner.generation, permit)
      permit.start()
    }
  }

  async run(owner: Owner, id: string, signal: AbortSignal, read: Read): Promise<Reply> {
    if (signal.aborted || owner.exited.aborted || this.find(owner, id)) return undefined
    if (this.waiting.size >= 4 && (this.active.size >= 2 || this.active.has(owner.generation)))
      return undefined

    const controller = new AbortController()
    let start!: () => void
    const ready = new Promise<void>((resolve) => {
      start = resolve
    })
    let rendering = false
    const finish = () => {
      signal.removeEventListener('abort', cancel)
      owner.exited.removeEventListener('abort', cancel)
      this.waiting.delete(permit)
      if (this.active.get(owner.generation) === permit) this.active.delete(owner.generation)
      this.admit()
    }
    const cancel = () => {
      controller.abort()
      if (rendering) finish()
      else if (this.waiting.delete(permit)) start()
      // While loading, the read's finally block owns release, even on process exit.
    }
    const permit = { owner, id, start, cancel }
    signal.addEventListener('abort', cancel, { once: true })
    owner.exited.addEventListener('abort', cancel, { once: true })
    this.waiting.add(permit)
    this.admit()
    try {
      await ready
      if (controller.signal.aborted) return undefined
      const reply = await read(controller.signal)
      if (controller.signal.aborted) return undefined
      if (typeof reply?.data === 'string') {
        // Session cancellation cannot stop an already-running native decoder.
        signal.removeEventListener('abort', cancel)
        rendering = true
      }
      return reply
    } finally {
      if (!rendering) finish()
    }
  }
}
