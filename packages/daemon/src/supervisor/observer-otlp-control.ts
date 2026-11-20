import { randomBytes } from 'node:crypto'
import type { OtlpScopeDescriptor } from '@agnes/observability/observer'
import { jcs } from '@agnes/protocol'
import { deadOtlpScope } from './observer-otlp-native.js'
import type { WorkerPool } from './worker-pool.js'

type Worker = NonNullable<ReturnType<WorkerPool['businessWorker']>>
type Original = {
  sequence: number
  host: string
  exit: Promise<boolean>
  exited: boolean
  waiters: Set<() => void>
}
export class OtlpControlCapacity extends Error {
  constructor() {
    super('observerOtlpCapacity')
  }
}
const never = () => new Promise<void>(() => {})
/** One subscription to the PRE-captured original exit future; only live obligations retain callbacks. */
export function createOtlpControl(pool: WorkerPool, ownerGeneration: string) {
  const links = new WeakMap<object, Original>()
  let outstanding = 0,
    exitWaiters = 0
  const available = new Set<() => void>()
  const watchExit = (original: Original, callback: () => void) => {
    if (original.exited) {
      callback()
      return () => {}
    }
    if (exitWaiters >= 512) throw new OtlpControlCapacity()
    let live = true
    const off = () => {
      if (live) {
        live = false
        original.waiters.delete(wake)
        exitWaiters--
      }
    }
    const wake = () => {
      off()
      callback()
    }
    original.waiters.add(wake)
    exitWaiters++
    return off
  }
  const enter = (priority: boolean) => {
    if (outstanding >= (priority ? 8 : 7)) throw new OtlpControlCapacity()
    outstanding++
    return () => {
      outstanding--
      for (const wake of available) wake()
      available.clear()
    }
  }
  return {
    health: () => ({ outstanding, exitWaiters, slotWaiters: available.size }),
    async operation<T>(work: () => Promise<T>) {
      const release = enter(false)
      try {
        return await work()
      } finally {
        release()
      }
    },
    async priority<T>(work: () => Promise<T>) {
      const release = enter(true)
      try {
        return await work()
      } finally {
        release()
      }
    },
    capture(worker: Worker, host: string) {
      let state = links.get(worker.link)
      if (!state) {
        state = {
          sequence: 0,
          host,
          exit: pool.waitForGenerationExit('@shared', worker.generation),
          exited: false,
          waiters: new Set(),
        }
        links.set(worker.link, state)
        const captured = state
        void captured.exit.then(
          (proven) => {
            if (proven !== true) return
            captured.exited = true
            for (const wake of captured.waiters) wake()
          },
          () => {},
        )
      }
      if (state.host !== host) throw Error('observerOwnerChanged')
      const original = state,
        exit = original.exit
      const current = () =>
        !original.exited &&
        pool.businessWorker()?.link === worker.link &&
        pool.businessWorker()?.generation === worker.generation
      const send = async (
        operation: 'install' | 'seal' | 'fence' | 'retire',
        scopeId: string,
        descriptor?: OtlpScopeDescriptor,
      ) => {
        const release = enter(operation === 'fence')
        try {
          if (!Number.isSafeInteger(original.sequence + 1)) throw Error('observerOtlpControlRefused')
          const input = {
            version: 1,
            ownerGeneration,
            workerGeneration: worker.generation,
            hostIncarnation: host,
            sequence: ++original.sequence,
            nonce: randomBytes(32).toString('hex'),
            scopeId,
            operation,
            ...(descriptor ? { descriptor } : {}),
          }
          try {
            const result = await worker.link.command('observer.otlp.context', input)
            const { descriptor: _, ...expected } = input
            if (jcs(result) !== jcs(expected)) throw Error('observerOtlpControlRefused')
            if (operation === 'install' && !current()) throw Error('observerOwnerChanged')
          } catch (error) {
            // N-2: an install refused with its scope fenced bound nothing; no exit proof is needed.
            if (operation === 'install' && deadOtlpScope(error)) throw error
            if ((await exit) !== true) await never()
            throw error
          }
        } finally {
          release()
        }
      }
      return {
        worker,
        host,
        exit,
        current,
        send,
        watchExit: (callback: () => void) => watchExit(original, callback),
        retire(scopeId: string, fenced: boolean) {
          // ONE removable exit callback per retained scope, also waking any current slot wait.
          return new Promise<void>((resolve) => {
            let slotWake: (() => void) | undefined,
              off = () => {}
            const ended = () => {
              slotWake?.()
              off()
              resolve()
            }
            off = watchExit(original, ended)
            if (original.exited) {
              off()
              resolve()
              return
            }
            const eventual = async (operation: 'fence' | 'seal' | 'retire') => {
              for (;;) {
                try {
                  return await send(operation, scopeId)
                } catch (error) {
                  if (!(error instanceof OtlpControlCapacity)) throw error
                  if (outstanding < (operation === 'fence' ? 8 : 7)) continue
                  if (available.size >= 512) throw error
                  let wake!: () => void
                  const slot = new Promise<void>((done) => {
                    wake = done
                    slotWake = wake
                    available.add(wake)
                  })
                  try {
                    await slot
                  } finally {
                    available.delete(wake)
                    if (slotWake === wake) slotWake = undefined
                  }
                  if (original.exited) throw Error('observerOwnerChanged')
                }
              }
            }
            void eventual(fenced ? 'fence' : 'seal')
              .then(() => eventual('retire'))
              .then(
                () => {
                  off()
                  resolve()
                },
                () => {
                  if (original.exited) {
                    off()
                    resolve()
                  }
                },
              )
          })
        },
      }
    },
  }
}
