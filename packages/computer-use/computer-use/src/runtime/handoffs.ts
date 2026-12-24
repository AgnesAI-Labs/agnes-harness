import { digest } from '@agnes/cua'
import type { Call, Handoff } from '@agnes/cua-contract'
import type { PersistenceMetadataNamespace } from '@agnes/extension-api'

export interface HandoffStore {
  park(call: Call, handoff: Handoff, signal: AbortSignal): Promise<{ handoffId: string }>
  loadHandoff(call: Call, id: string): Promise<Handoff>
  advance(call: Call, id: string, revision: number, epoch: number, to: Handoff['state']): Promise<Handoff>
}
export type ResolveHandoff = (
  id: string,
  revision: number,
  action: 'continue' | 'cancel',
  signal: AbortSignal,
) => Promise<{ revision: number; state: Handoff['state'] }>
type State = Handoff['state']
const transitions: Record<State, readonly State[]> = {
  waiting_for_user: ['paused', 'resuming', 'revoked', 'cancelled', 'expired'],
  paused: ['waiting_for_user', 'revoked', 'cancelled', 'expired'],
  resuming: ['paused', 'completed', 'revoked', 'cancelled', 'expired'],
  completed: [],
  expired: [],
  revoked: [],
  cancelled: [],
}
function requireCurrent(ok: unknown): asserts ok {
  if (!ok) throw new Error('STALE_HANDOFF')
}
function owner({ actor, profile, session, lane, generation }: Call) {
  return { actor, profile, session, lane, generation }
}
function key(call: Call, id: string) {
  return digest({ owner: owner(call), device: call.device, desktop: call.desktop, id })
}
function next(h: Handoff, to: State): Handoff {
  requireCurrent(transitions[h.state].includes(to))
  const invalidate = ['paused', 'cancelled', 'revoked', 'expired'].includes(to)
  return { ...h, state: to, revision: h.revision + 1, cancelEpoch: h.cancelEpoch + Number(invalidate) }
}

/** A Host-only continuation reference. It never carries reusable input or a permit. */
export function createDesktopHandoffs(store: PersistenceMetadataNamespace, now = Date.now) {
  function load(ctx: Call, id: string) {
    const k = key(ctx, id)
    const h = store.get(k) as Handoff | undefined
    requireCurrent(
      h &&
        h.id === id &&
        digest(h.owner) === digest(owner(ctx)) &&
        Object.hasOwn(transitions, h.state) &&
        Number.isFinite(Date.parse(h.expiresAt)),
    )
    if (transitions[h.state].length && Date.parse(h.expiresAt) <= now()) {
      const expired = next(h, 'expired')
      store.set(k, expired)
      return expired
    }
    return h
  }
  const ports: HandoffStore = {
    async park(ctx, h, signal) {
      return store.transaction(() => {
        signal.throwIfAborted()
        const k = key(ctx, h.id)
        requireCurrent(
          h.id &&
            h.operationId &&
            h.continuationRef &&
            h.state === 'waiting_for_user' &&
            h.revision === 1 &&
            h.cancelEpoch === ctx.cancelEpoch &&
            digest(h.owner) === digest(owner(ctx)) &&
            Date.parse(h.expiresAt) > now() &&
            store.get(k) === undefined,
        )
        store.set(k, h)
        return { handoffId: h.id }
      })
    },
    async loadHandoff(ctx, id) {
      return store.transaction(() => load(ctx, id))
    },
    async advance(ctx, id, revision, epoch, to) {
      return store.transaction(() => {
        const h = load(ctx, id)
        if (h.state === 'expired' || h.state === 'revoked') return h
        requireCurrent(h.revision === revision && h.cancelEpoch === epoch && epoch === ctx.cancelEpoch)
        const updated = next(h, to)
        store.set(key(ctx, id), updated)
        return updated
      })
    },
  }
  // Only the transaction that wins waiting -> resuming may request a new turn.
  // A crash or an indeterminate wake leaves resuming for reconciliation.
  function resolver(
    ctx: Call,
    resume: (claim: Handoff, signal: AbortSignal) => Promise<void>,
  ): ResolveHandoff {
    return async (id, revision, action, signal) => {
      signal.throwIfAborted()
      requireCurrent(action === 'continue' || action === 'cancel')
      const { record, won } = store.transaction(() => {
        const h = load(ctx, id)
        if (h.revision !== revision || h.cancelEpoch !== ctx.cancelEpoch || !transitions[h.state].length)
          return { record: h, won: false }
        const updated = next(h, action === 'continue' ? 'resuming' : 'cancelled')
        store.set(key(ctx, id), updated)
        return { record: updated, won: true }
      })
      if (won && record.state === 'resuming') {
        await resume(record, signal)
      }
      const current = await ports.loadHandoff(ctx, id)
      return { revision: current.revision, state: current.state }
    }
  }
  function extend(ctx: Call, snapshot: Handoff) {
    return store.transaction(() => {
      const h = load(ctx, snapshot.id)
      if (h.state !== 'waiting_for_user' && h.state !== 'paused') return h
      requireCurrent(
        h.revision === snapshot.revision &&
          h.cancelEpoch === ctx.cancelEpoch &&
          h.cancelEpoch === snapshot.cancelEpoch &&
          h.expiresAt === snapshot.expiresAt,
      )
      const expiresAt = new Date(Date.parse(h.expiresAt) + 30 * 60_000).toISOString()
      const updated = { ...h, revision: h.revision + 1, expiresAt }
      store.set(key(ctx, h.id), updated)
      return updated
    })
  }
  return { ...ports, resolver, extend }
}
