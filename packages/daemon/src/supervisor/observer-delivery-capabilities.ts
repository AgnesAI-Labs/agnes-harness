import { randomBytes } from 'node:crypto'
import type { ObserverGrant, ObserverPrepared, ObserverReceipt } from '@agnes/protocol'
import type { WorkerPool } from './worker-pool.js'

export type ObserverDeliveryProof = {
  id: string
  nonce: string
  grant: ObserverGrant
  manifest: ObserverPrepared
  receipt?: ObserverReceipt
  bodyDigest: string
  checkpointDigest: string
  origin: string
  routeGeneration: string
  credential: unknown
  operation: 'prepare' | 'acknowledge'
}
type Lane = { incarnation: string; sequence: number }
const lane = (value: unknown): Lane => {
  const state = value as Lane
  if (
    !state ||
    !/^[0-9a-f]{64}$/.test(state.incarnation) ||
    !Number.isSafeInteger(state.sequence) ||
    state.sequence < 0
  )
    throw Error('observerDeliverySequence')
  return state
}
/** Each owner pins one authenticated link and its original process-exit proof. */
export function createObserverDeliveryClient(
  pool: Pick<WorkerPool, 'businessWorker' | 'waitForGenerationExit'>,
  daemonGeneration: string,
) {
  const lifetime = new AbortController()
  let pinned: NonNullable<ReturnType<WorkerPool['businessWorker']>> | undefined,
    exited: Promise<boolean> | undefined,
    state: Lane | undefined,
    fenced = false,
    tail: Promise<unknown> = Promise.resolve()
  const execute = async (proof: ObserverDeliveryProof, caller: AbortSignal) => {
    const signal = AbortSignal.any([caller, lifetime.signal])
    signal.throwIfAborted()
    if (fenced) throw Error('observerDeliveryFenced')
    const current = pool.businessWorker()
    if (!current || (pinned && (pinned.link !== current.link || pinned.generation !== current.generation)))
      throw Error('observerOwnerChanged')
    if (!pinned) {
      pinned = current
      exited = pool.waitForGenerationExit('@shared', current.generation)
    }
    const owner = pinned,
      link = owner.link
    state ??= lane(await link.command('observer.delivery.inspect', {}))
    const original = state
    const cancel = () => {
      void link.command('observer.cancel', { runId: proof.nonce }).catch(() => undefined)
    }
    signal.addEventListener('abort', cancel, { once: true })
    try {
      signal.throwIfAborted()
      const result = await link.command('observer.delivery', {
        ...structuredClone(proof),
        ...original,
        daemonGeneration,
        workerGeneration: owner.generation,
      })
      state = { ...original, sequence: original.sequence + 1 }
      signal.throwIfAborted()
      return result as { seq: number }
    } catch (error) {
      fenced = true
      // A reply loss can leave a consumed sequence and a still-running writer. The private
      // reconciliation command aborts and drains only delivery, then rotates its incarnation.
      try {
        state = lane(
          await link.command('observer.delivery.reconcile', {
            incarnation: original.incarnation,
            nonce: randomBytes(32).toString('hex'),
          }),
        )
        fenced = false
      } catch {
        // Socket closure is not process completion. The captured promise never follows a replacement.
        await exited
      }
      throw error
    } finally {
      signal.removeEventListener('abort', cancel)
    }
  }
  return {
    execute(proof: ObserverDeliveryProof, signal: AbortSignal) {
      const snapshot = structuredClone(proof)
      const pending = tail.catch(() => undefined).then(() => execute(snapshot, signal))
      tail = pending.then(
        () => undefined,
        () => undefined,
      )
      return pending
    },
    async close() {
      lifetime.abort()
      await tail
    },
  }
}
