import { AsyncLocalStorage } from 'node:async_hooks'
import { randomBytes } from 'node:crypto'
import type { Host } from '@agnes/host'
import {
  jcs,
  type ObserverGrant,
  type ObserverPrepared,
  type ObserverReceipt,
  validateAgainst,
} from '@agnes/protocol'
import {
  ObserverGrant as GrantSchema,
  ObserverPrepared as PreparedSchema,
  ObserverReceipt as ReceiptSchema,
} from '@agnes/protocol/gen/session-v1'

type Envelope = {
  incarnation: string
  sequence: number
  id: string
  nonce: string
  daemonGeneration: string
  workerGeneration: number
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
type Scope = { envelope: Envelope; abort: AbortController; consumed: boolean }
const random = () => randomBytes(32).toString('hex')
const digest = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
function denied(reason = 'observerDeliveryUnverified'): never {
  throw Error(reason)
}
function snapshot(raw: unknown, generation: number): Envelope {
  const e = structuredClone(raw) as Envelope
  if (
    !e ||
    !digest(e.incarnation) ||
    !digest(e.nonce) ||
    !digest(e.bodyDigest) ||
    !digest(e.checkpointDigest) ||
    !Number.isSafeInteger(e.sequence) ||
    e.sequence < 0 ||
    e.workerGeneration !== generation ||
    typeof e.id !== 'string' ||
    !e.id ||
    e.id.length > 256 ||
    typeof e.daemonGeneration !== 'string' ||
    !e.daemonGeneration ||
    e.daemonGeneration.length > 128 ||
    typeof e.routeGeneration !== 'string' ||
    !e.routeGeneration ||
    e.routeGeneration.length > 128 ||
    typeof e.origin !== 'string' ||
    e.origin.length > 2048 ||
    !e.origin.startsWith('https://') ||
    !validateAgainst(GrantSchema, e.grant).ok ||
    !validateAgainst(PreparedSchema, e.manifest).ok ||
    (e.operation !== 'prepare' && e.operation !== 'acknowledge') ||
    (e.operation === 'acknowledge' && !validateAgainst(ReceiptSchema, e.receipt).ok)
  )
    denied()
  // Usage and trajectory share this one-use lane; each proof binds one channel's grant and manifest.
  if (
    (e.grant.channel !== 'usage' && e.grant.channel !== 'trajectory') ||
    e.manifest.channel !== e.grant.channel ||
    (e.receipt !== undefined && e.receipt.channel !== e.grant.channel) ||
    e.grant.destinationId !== e.manifest.destinationId ||
    e.grant.streamId !== e.manifest.streamId ||
    e.grant.epoch !== e.manifest.epoch ||
    e.grant.rulesDigest !== e.manifest.rulesDigest
  )
    denied()
  return e
}

/** Only the authenticated executable dispatch owns execute/reconcile. Nothing installs wire proof
 * through public observer commands. ALS survives clones and awaits, while consumption is synchronous. */
export function createWorkerDeliveryLane(host: () => Host, generation: number) {
  const scopes = new AsyncLocalStorage<Scope>()
  const active = new Map<string, { abort: AbortController; done: Promise<void> }>()
  let incarnation = random(),
    sequence = 0,
    fenced = false,
    closed = false
  let reconciliation: { key: string; result: Promise<{ incarnation: string; sequence: number }> } | undefined
  const inspect = () => ({ incarnation, sequence })
  const consume = (id: string, operation: Envelope['operation'], check: (e: Envelope) => boolean) => {
    const scope = scopes.getStore()
    if (
      !scope ||
      scope.consumed ||
      scope.abort.signal.aborted ||
      fenced ||
      closed ||
      scope.envelope.incarnation !== incarnation ||
      scope.envelope.id !== id ||
      scope.envelope.operation !== operation ||
      !check(scope.envelope)
    )
      return false
    scope.consumed = true
    return true
  }
  return {
    inspect,
    verifyPrepared: (id: string, manifest: ObserverPrepared, grant: ObserverGrant) =>
      consume(id, 'prepare', (e) => jcs(e.manifest) === jcs(manifest) && jcs(e.grant) === jcs(grant)),
    verifyReceipt: (id: string, receipt: ObserverReceipt, prepared: ObserverPrepared) =>
      consume(id, 'acknowledge', (e) => jcs(e.receipt) === jcs(receipt) && jcs(e.manifest) === jcs(prepared)),
    async execute(raw: unknown): Promise<{ seq: number }> {
      if (closed || fenced) denied('observerDeliveryFenced')
      const envelope = snapshot(raw, generation)
      if (envelope.incarnation !== incarnation || envelope.sequence !== sequence) {
        fenced = true
        denied('observerDeliverySequence')
      }
      if (active.size >= 2 || active.has(envelope.nonce)) denied('observerDeliveryBusy')
      const producer = host().observerDelivery
      if (!producer) denied('observerDeliveryUnavailable')
      sequence++
      const abort = new AbortController()
      let finish!: () => void
      const done = new Promise<void>((resolve) => {
        finish = resolve
      })
      active.set(envelope.nonce, { abort, done })
      try {
        return await scopes.run({ envelope, abort, consumed: false }, async () => {
          const execution = producer(
            envelope.id,
            envelope.operation,
            envelope.operation === 'prepare' ? envelope.manifest : (envelope.receipt ?? denied()),
            { credential: envelope.credential, signal: abort.signal },
          )
          try {
            return await execution.result
          } finally {
            await execution.drained
          }
        })
      } finally {
        active.delete(envelope.nonce)
        finish()
      }
    },
    cancel(nonce: unknown) {
      if (typeof nonce === 'string') active.get(nonce)?.abort.abort()
    },
    reconcile(raw: unknown): Promise<{ incarnation: string; sequence: number }> {
      const input = raw as { incarnation: string; nonce: string }
      if (!input || !digest(input.incarnation) || !digest(input.nonce))
        return Promise.reject(Error('observerDeliveryUnverified'))
      const key = `${input.incarnation}:${input.nonce}`
      if (reconciliation?.key === key) return reconciliation.result
      if (closed || input.incarnation !== incarnation)
        return Promise.reject(Error('observerDeliverySequence'))
      fenced = true
      for (const entry of active.values()) entry.abort.abort()
      const result = Promise.all([...active.values()].map((entry) => entry.done)).then(() => {
        if (closed) denied('observerDeliveryFenced')
        incarnation = random()
        sequence = 0
        fenced = false
        return inspect()
      })
      reconciliation = { key, result }
      return result
    },
    async close() {
      closed = fenced = true
      for (const entry of active.values()) entry.abort.abort()
      await Promise.all([...active.values()].map((entry) => entry.done))
    },
  }
}
