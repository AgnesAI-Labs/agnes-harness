import type { openObserverSessionProjection } from '@agnes/core-ledger/project/observer-projection'
import type { ObserverReadPort } from '@agnes/observability/contract'
import type { EventEnvelope, ObserverIdentity } from '@agnes/protocol'
export type RebuildSeed = NonNullable<Parameters<typeof openObserverSessionProjection>[2]>['rebuild']
/** Only bounded source metadata is retained; each pass closes before the next lease opens. */
export async function inspectUsageScope(
  read: ObserverReadPort,
  id: string,
  head: number,
  signal: AbortSignal,
) {
  const scan = async (consume: (event: Readonly<EventEnvelope>) => void) => {
    const lease = await read.snapshot?.(id, head, signal)
    try {
      for (let from = 1; from <= head; ) {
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
      return await (lease ? lease.integrityAt(head, signal) : read.integrityAt(id, head, signal))
    } finally {
      await lease?.close()
    }
  }
  let selected = false,
    grants = false,
    identity: ObserverIdentity | undefined,
    bindingIdentity: ObserverIdentity | undefined,
    binding: NonNullable<RebuildSeed>['binding'] | undefined
  const digest = await scan((event) => {
    if (event.type === 'session/start') {
      selected = false
      grants = false
      identity = undefined
      binding = undefined
      bindingIdentity = undefined
    }
    if (event.origin !== 'system' || event.trust !== 'trusted') return
    if (event.type === 'x/observer/local-admission' || event.type === 'x/observer/rebuild-binding')
      selected = true
    if (event.type === 'x/observer/identity') identity = event.data as ObserverIdentity
    if (event.type === 'x/observer/rebuild-binding' && !binding) {
      binding = { seq: event.seq, data: event.data as NonNullable<RebuildSeed>['binding']['data'] }
      bindingIdentity = identity
    }
    if (event.type === 'x/observer/grant') grants = true
  })
  let rebuild: RebuildSeed
  if (binding) {
    if (!bindingIdentity) throw Error('projectionRulesUnavailable')
    let rulesEvent: NonNullable<RebuildSeed>['rulesEvent'] | undefined
    const next = await scan((event) => {
      if (
        !rulesEvent &&
        event.seq < binding!.seq &&
        event.type === 'x/observer/rules' &&
        event.origin === 'system' &&
        event.trust === 'trusted' &&
        (event.data as { rulesDigest: string }).rulesDigest === binding!.data.rulesDigest
      )
        rulesEvent = { seq: event.seq, data: event.data as NonNullable<RebuildSeed>['rulesEvent']['data'] }
    })
    if (next !== digest) throw Error('observerSourceChanged')
    if (!rulesEvent) throw Error('projectionRulesUnavailable')
    rebuild = { rulesEvent, binding, streamId: bindingIdentity.streamId }
  }
  return { selected, grants, rebuild }
}
