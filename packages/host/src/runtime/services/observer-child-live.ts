import { randomBytes } from 'node:crypto'
import { hasChildControl, type Kernel } from '@agnes/core'

/** One live resident child as the Host holds it; a read grants nothing. */
export type ObserverChildLive = Readonly<{
  version: 1
  childSessionId: string
  parentSessionId: string
  creationId: string
  kind: 'spawn' | 'fork'
  boundarySeq: number
  childIncarnation: string
}>
/** The exact live child object a child-addressed Observer step is bound to. */
export type ObserverChildTarget = Readonly<{ parentSessionId: string; childIncarnation: string }>

const incarnations = new WeakMap<object, string>()
/** Random per live session object, never derived from ledger JSON; a replacement object gets a new value. */
function incarnation(session: object) {
  let value = incarnations.get(session)
  if (!value) {
    value = randomBytes(32).toString('hex')
    incarnations.set(session, value)
  }
  return value
}

const hash = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const id = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= 512
function closed(value: unknown, keys: string): value is Record<string, unknown> {
  return (
    !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).sort().join() === keys
  )
}
export function isObserverChildTarget(value: unknown): value is ObserverChildTarget {
  return (
    closed(value, 'childIncarnation,parentSessionId') &&
    id(value.parentSessionId) &&
    hash(value.childIncarnation)
  )
}
const unsupported = () => Error('observerSourceUnsupported')

/**
 * Bound to the SAME actual Kernel and selected storage. A live child is `kernel.get(id)`, not closing,
 * whose parent descriptor and committed task record name the same parent. Nothing is opened or woken.
 */
export function createObserverChildLive(kernel: Kernel, storage: object, owner: AbortSignal) {
  const read = async (childId: string, signal: AbortSignal) => {
    const session = kernel.get(childId),
      parent = session?.d.log.parent
    const current = () =>
      !owner.aborted &&
      !signal.aborted &&
      !!session &&
      !session.closingOrClosed &&
      kernel.get(childId) === session &&
      session.d.log.storage === storage
    if (!current() || !parent || !hasChildControl(storage)) throw unsupported()
    const record = await storage.lookupByKey(childId)
    if (
      !current() ||
      !record ||
      record.childKey !== childId ||
      record.parentKey !== parent.key ||
      record.boundarySeq !== parent.boundarySeq ||
      record.creationPhase !== 'committed' ||
      (record.kind !== 'spawn' && record.kind !== 'fork')
    )
      throw unsupported()
    const live: ObserverChildLive = {
      version: 1,
      childSessionId: childId,
      parentSessionId: parent.key,
      creationId: record.creationId,
      kind: record.kind,
      boundarySeq: record.boundarySeq,
      childIncarnation: incarnation(session!),
    }
    return { session: session!, live }
  }
  return {
    /** `otlp.child`: `{version: 1, childSessionId}` with the command's own id. */
    async lookup(childId: string, input: unknown, signal: AbortSignal): Promise<ObserverChildLive> {
      if (!closed(input, 'childSessionId,version') || input.version !== 1 || input.childSessionId !== childId)
        throw unsupported()
      return (await read(childId, signal)).live
    },
    /** The same live child object for a child-addressed step, or a refusal. */
    async target(childId: string, target: unknown, signal: AbortSignal) {
      if (!isObserverChildTarget(target)) throw unsupported()
      const value = await read(childId, signal)
      if (
        value.live.parentSessionId !== target.parentSessionId ||
        value.live.childIncarnation !== target.childIncarnation
      )
        throw unsupported()
      return value
    },
  }
}
export type ObserverChildLiveReader = ReturnType<typeof createObserverChildLive>
