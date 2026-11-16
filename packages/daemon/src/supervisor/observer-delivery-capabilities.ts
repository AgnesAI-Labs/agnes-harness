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
export type ObserverDeliveryExecution = Readonly<{ result: Promise<{ seq: number }>; drained: Promise<void> }>
const executions = new WeakMap<
  ObserverDeliveryExecution,
  { owner: object; issued: boolean; drained: boolean }
>()
const owners = new WeakMap<object, object>()
/** Credit only an exact original local execution that drained without issuing a writer command. */
export function neverIssuedDeliveryWrite(owner: object, execution: ObserverDeliveryExecution): boolean {
  const original = executions.get(execution)
  return (
    !!original &&
    owners.get(owner) === original.owner &&
    original.drained === true &&
    original.issued === false
  )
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
  const instance = Object.freeze({})
  const lifetime = new AbortController()
  let pinned: NonNullable<ReturnType<WorkerPool['businessWorker']>> | undefined,
    exited: Promise<boolean> | undefined,
    state: Lane | undefined,
    fenced = false,
    tail: Promise<unknown> = Promise.resolve()
  const execute = async (
    proof: ObserverDeliveryProof,
    caller: AbortSignal,
    originalWork: { issued: boolean },
  ) => {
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
    let inspectReplied = false
    try {
      state ??= lane(
        await link.command(
          'observer.delivery.inspect',
          {},
          {
            onReply: () => {
              inspectReplied = true
            },
          },
        ),
      )
    } catch (error) {
      fenced = true
      if (!inspectReplied && (await exited) !== true) await new Promise<void>(() => {})
      throw error
    }
    const original = state
    const cancel = () => {
      void link.command('observer.cancel', { runId: proof.nonce }).catch(() => undefined)
    }
    signal.addEventListener('abort', cancel, { once: true })
    try {
      signal.throwIfAborted()
      originalWork.issued = true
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
        if ((await exited) !== true) await new Promise<void>(() => {})
      }
      throw error
    } finally {
      signal.removeEventListener('abort', cancel)
    }
  }
  const executeOwned = (proof: ObserverDeliveryProof, signal: AbortSignal): ObserverDeliveryExecution => {
    // Register before cloning, queueing or the initial inspect can start original work.
    const original = { owner: instance, issued: false, drained: false }
    let input: () => ObserverDeliveryProof = () => {
      throw Error('observerDeliveryUnverified')
    }
    const pending = tail.catch(() => undefined).then(() => execute(input(), signal, original))
    const drained = pending.then(
      () => {
        original.drained = true
      },
      () => {
        original.drained = true
      },
    )
    const execution = Object.freeze({ result: pending, drained })
    executions.set(execution, original)
    tail = drained
    try {
      const snapshot = structuredClone(proof)
      input = () => snapshot
    } catch (error) {
      input = () => {
        throw error
      }
    }
    return execution
  }
  const client = {
    executeOwned,
    execute: (proof: ObserverDeliveryProof, signal: AbortSignal) => executeOwned(proof, signal).result,
    async close() {
      lifetime.abort()
      await tail
    },
  }
  owners.set(client, instance)
  return client
}
