import type { openObserverSessionProjection } from '@agnes/core-ledger/project/observer-projection'
import type { ObserverReadPort } from '@agnes/observability/contract'
import type { EventEnvelope, ObserverIdentity } from '@agnes/protocol'
export type RebuildSeed = NonNullable<Parameters<typeof openObserverSessionProjection>[2]>['rebuild']
/**
 * The scope fold over one verified source prefix, bound to that prefix's integrity digest. It is
 * derived state kept in the disposable projection index, never evidence on its own: the next pass
 * resumes from it only after its own fresh lease verifies the same digest at `throughSeq`.
 */
export type UsageScopeState = {
  throughSeq: number
  digest: string
  selected: boolean
  grants: boolean
  identity?: ObserverIdentity
  binding?: NonNullable<RebuildSeed>['binding']
  bindingIdentity?: ObserverIdentity
  rebuild?: RebuildSeed
}
type Source = {
  scan(from: number, consume: (event: Readonly<EventEnvelope>) => void): Promise<void>
  integrityAt(seq: number): Promise<string>
}
function fold(state: UsageScopeState, event: Readonly<EventEnvelope>): void {
  if (event.type === 'session/start') {
    state.selected = false
    state.grants = false
    delete state.identity
    delete state.binding
    delete state.bindingIdentity
    delete state.rebuild
  }
  if (event.origin !== 'system' || event.trust !== 'trusted') return
  if (event.type === 'x/observer/local-admission' || event.type === 'x/observer/rebuild-binding')
    state.selected = true
  if (event.type === 'x/observer/identity') state.identity = event.data as ObserverIdentity
  if (event.type === 'x/observer/rebuild-binding' && !state.binding) {
    state.binding = { seq: event.seq, data: event.data as NonNullable<RebuildSeed>['binding']['data'] }
    if (state.identity) state.bindingIdentity = state.identity
    else delete state.bindingIdentity
    delete state.rebuild
  }
  if (event.type === 'x/observer/grant') state.grants = true
}
/**
 * Only bounded source metadata is retained; each pass closes before the next lease opens. With a
 * previous fold, the pass first has its lease verify the source through that fold's cut and
 * resumes only on an identical digest; any mismatch (restored or replaced source) folds from 1.
 */
export async function inspectUsageScope(
  read: ObserverReadPort,
  id: string,
  head: number,
  signal: AbortSignal,
  previous?: UsageScopeState,
): Promise<{ selected: boolean; grants: boolean; rebuild: RebuildSeed; state: UsageScopeState }> {
  const leased = async <T>(work: (source: Source) => Promise<T>): Promise<T> => {
    const lease = await read.snapshot?.(id, head, signal)
    try {
      return await work({
        async scan(from, consume) {
          while (from <= head) {
            const query = {
              fromSeq: from,
              toSeq: head,
              limit: 64,
              maxBytes: 1024 * 1024,
              maxEventBytes: 4 * 1024 * 1024,
            }
            const page = lease ? await lease.scan(query, signal) : await read.scan(id, query, signal)
            if (page.nextSeq <= from || page.nextSeq > head + 1) throw Error('observerSourceUnsupported')
            for (const event of page.events) consume(event)
            from = page.nextSeq
          }
        },
        integrityAt: (seq) => (lease ? lease.integrityAt(seq, signal) : read.integrityAt(id, seq, signal)),
      })
    } finally {
      await lease?.close()
    }
  }
  const state = await leased(async (source) => {
    let resumed: UsageScopeState | undefined
    if (previous && previous.throughSeq >= 1 && previous.throughSeq <= head)
      if ((await source.integrityAt(previous.throughSeq)) === previous.digest) resumed = previous
    const next: UsageScopeState = resumed ?? { throughSeq: 0, digest: '', selected: false, grants: false }
    await source.scan(next.throughSeq + 1, (event) => fold(next, event))
    if (next.throughSeq !== head) next.digest = await source.integrityAt(head)
    next.throughSeq = head
    return next
  })
  const binding = state.binding
  if (binding && !state.rebuild) {
    if (!state.bindingIdentity) throw Error('projectionRulesUnavailable')
    let rulesEvent: NonNullable<RebuildSeed>['rulesEvent'] | undefined
    const digest = await leased(async (source) => {
      await source.scan(1, (event) => {
        if (
          !rulesEvent &&
          event.seq < binding.seq &&
          event.type === 'x/observer/rules' &&
          event.origin === 'system' &&
          event.trust === 'trusted' &&
          (event.data as { rulesDigest: string }).rulesDigest === binding.data.rulesDigest
        )
          rulesEvent = { seq: event.seq, data: event.data as NonNullable<RebuildSeed>['rulesEvent']['data'] }
      })
      return source.integrityAt(head)
    })
    if (digest !== state.digest) throw Error('observerSourceChanged')
    if (!rulesEvent) throw Error('projectionRulesUnavailable')
    state.rebuild = { rulesEvent, binding, streamId: state.bindingIdentity.streamId }
  }
  return { selected: state.selected, grants: state.grants, rebuild: state.rebuild, state }
}
