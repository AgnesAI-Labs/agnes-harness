import type { Kernel } from '@agnes/core'
import { type EventEnvelope, jcs, type ObserverGrant, sha256Hex, validateAgainst } from '@agnes/protocol'
import {
  ObserverGrant as GrantSchema,
  ObserverChildOrigin,
  ObserverIdentity,
  ObserverLocalAdmission,
  ObserverPrepared,
  ObserverRebuildBinding,
  ObserverReceipt,
  ObserverRevoke,
  ObserverRulesBoundary,
  ObserverRulesEvent,
} from '@agnes/protocol/gen/session-v1'

const controls = {
  'x/observer/identity': ObserverIdentity,
  'x/observer/child-origin': ObserverChildOrigin,
  'x/observer/local-admission': ObserverLocalAdmission,
  'x/observer/rules': ObserverRulesEvent,
  'x/observer/rules-boundary': ObserverRulesBoundary,
  'x/observer/rebuild-binding': ObserverRebuildBinding,
  'x/observer/grant': GrantSchema,
  'x/observer/revoke': ObserverRevoke,
  'x/observer/prepared': ObserverPrepared,
  'x/observer/receipt': ObserverReceipt,
}
/** Classification removes proof only; it never advances M or treats type/JSON trust as authority. */
export function observerSourceControl(event: Readonly<EventEnvelope>): 'none' | 'other' | 'otlp' | 'unknown' {
  const schema = Object.hasOwn(controls, event.type)
    ? controls[event.type as keyof typeof controls]
    : undefined
  if (!schema) return event.type.startsWith('x/observer/') ? 'unknown' : 'none'
  if (
    event.origin !== 'system' ||
    event.trust !== 'trusted' ||
    event.lane !== 'main' ||
    !validateAgainst(schema, event.data).ok
  )
    return 'unknown'
  if (
    ['x/observer/grant', 'x/observer/revoke', 'x/observer/prepared', 'x/observer/receipt'].includes(
      event.type,
    )
  ) {
    const channel = (event.data as { channel?: unknown }).channel
    return channel === 'otlp' ? 'otlp' : channel === 'usage' || channel === 'trajectory' ? 'other' : 'unknown'
  }
  return 'otlp'
}

/** Deterministic data binding only; it carries no subscription or permission. */
export function observerSourceBinding(grant: ObserverGrant, startDigest: string) {
  return sha256Hex(jcs([grant.streamId, startDigest]))
}

type Session = NonNullable<ReturnType<Kernel['get']>>
type State = {
  session: Session
  epoch: number
  references: number
  ready: boolean
  failed: boolean
  /** Valid child origins appended to this live session (F6). */
  origins: number
  abort: AbortController
  off(): void
  grantActorDigest?: string
  grant?: string
  sourceBinding?: string
  originCurrent?: () => boolean
}
/** Verified traversal initializes metadata; actual committed control notifications only remove it. */
export function createObserverSourceCurrent(
  kernel: Kernel,
  signal: AbortSignal,
  origins?: import('./observer-origin-state.js').ObserverOriginState,
) {
  const states = new Map<string, State>()
  const invalidate = (state: State) => {
    state.ready = false
    state.abort.abort()
    if (!Number.isSafeInteger(state.epoch + 1)) state.failed = true
    else state.epoch++
  }
  signal.addEventListener(
    'abort',
    () => {
      for (const state of states.values()) {
        invalidate(state)
        state.off()
      }
      states.clear()
    },
    { once: true },
  )
  return {
    health: () => ({ records: states.size }),
    begin(id: string, session: Session) {
      signal.throwIfAborted()
      if (kernel.get(id) !== session || session.closingOrClosed) throw Error('observerSourceUnsupported')
      let state = states.get(id)
      if (state && state.session !== session) {
        invalidate(state)
        state.off()
        states.delete(id)
        state = undefined
      }
      if (!state) {
        if (states.size >= 512) throw Error('observerOtlpCapacity')
        const record: State = {
          session,
          epoch: 0,
          references: 0,
          ready: false,
          failed: false,
          origins: 0,
          abort: new AbortController(),
          off() {},
        }
        record.off = session.onAppended((events) => {
          for (const event of events) {
            const kind = observerSourceControl(event)
            // F1: a valid child origin is non-permission metadata; the witness gates new scopes instead.
            if (kind === 'otlp' && event.type === 'x/observer/child-origin') {
              if (Number.isSafeInteger(record.origins + 1)) record.origins++
              else invalidate(record)
            } else if (kind === 'otlp' || kind === 'unknown') invalidate(record)
          }
        })
        states.set(id, record)
        state = record
      }
      const origin = origins?.get(session)
      const originsCurrent = () => !!origin?.proof && origins?.get(session) === origin
      const record = state,
        epoch = state.epoch,
        appended = state.origins
      return {
        current: () =>
          !signal.aborted && !record.failed && record.epoch === epoch && kernel.get(id) === session,
        refuse: () => invalidate(record),
        originProof: origin?.proof,
        originsCurrent,
        discard() {
          if (!record.references && states.get(id) === record) {
            record.ready = false
            record.off()
            states.delete(id)
          }
        },
        publish(
          grant: ObserverGrant | undefined,
          startDigest: string,
          grantActorDigest?: string,
          requiresOrigins = false,
        ) {
          if (!grant && !record.references) {
            record.off()
            if (states.get(id) === record) states.delete(id)
            return
          }
          if (
            (requiresOrigins && !originsCurrent()) ||
            signal.aborted ||
            record.failed ||
            record.epoch !== epoch ||
            // F6: an origin this admission's head did not cover is witnessed before any publication.
            record.origins !== appended ||
            kernel.get(id) !== session ||
            !grant ||
            !grantActorDigest ||
            !/^[a-f0-9]{64}$/.test(grantActorDigest) ||
            grant.channel !== 'otlp' ||
            !validateAgainst(GrantSchema, grant).ok ||
            !/^[a-f0-9]{64}$/.test(startDigest)
          )
            return
          const serialized = jcs(grant),
            binding = observerSourceBinding(grant, startDigest)
          if (
            record.grant !== serialized ||
            record.grantActorDigest !== grantActorDigest ||
            record.sourceBinding !== binding ||
            record.abort.signal.aborted
          ) {
            record.abort.abort()
            record.abort = new AbortController()
          }
          record.grant = serialized
          record.grantActorDigest = grantActorDigest
          record.sourceBinding = binding
          // F2: a binding whose prefix held origins fails only on a rebind, birth seeding or replacement;
          // origin marks and the witness never fail it. One without origins never depended on origin state.
          const fence = origins?.fence(session)
          record.originCurrent =
            requiresOrigins && origins ? () => origins.fence(session) === fence : () => true
          record.ready = true
          return binding
        },
      }
    },
    bind(id: string, grant: ObserverGrant, sourceBinding: string, grantActorDigest: string) {
      const state = states.get(id)
      if (
        !state?.ready ||
        state.failed ||
        state.grant !== jcs(grant) ||
        state.grantActorDigest !== grantActorDigest ||
        state.sourceBinding !== sourceBinding
      )
        return
      const epoch = state.epoch,
        abort = state.abort
      const current = () =>
        !signal.aborted &&
        state.ready &&
        state.originCurrent?.() === true &&
        !state.failed &&
        state.epoch === epoch &&
        state.abort === abort &&
        !abort.signal.aborted &&
        !state.session.closingOrClosed &&
        kernel.get(id) === state.session &&
        state.grant === jcs(grant) &&
        state.grantActorDigest === grantActorDigest &&
        state.sourceBinding === sourceBinding
      if (!current()) return
      state.references++
      let released = false
      return Object.freeze({
        signal: abort.signal,
        current,
        release() {
          if (released) return
          released = true
          if (--state.references === 0) {
            invalidate(state)
            state.off()
            if (states.get(id) === state) states.delete(id)
          }
        },
      })
    },
  }
}
