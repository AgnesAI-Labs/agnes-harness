import { createHash } from 'node:crypto'
import type { ObserverRecordOrigin } from '@agnes/core-ledger/project/observer-projection'
import {
  createIngestManifest,
  type UsageManifest,
  type UsagePair,
  type UsageStore,
} from '@agnes/observability/observer'
import { jcs, type ObserverGrant, sha256Hex } from '@agnes/protocol'
import type { SessionState, UsageContext } from './observer-usage-context.js'

type SourceProof = { generation: string; throughSeq: number; integrityDigest: string }
export function usageSelectionManifest(
  grant: ObserverGrant,
  pairs: readonly UsagePair[],
  firstPreparedAt: string,
): UsageManifest {
  return createIngestManifest({
    version: 'agh-observer-ingest/1',
    channel: 'usage',
    destinationId: grant.destinationId,
    streamId: grant.streamId,
    epoch: grant.epoch,
    rulesDigest: grant.rulesDigest,
    firstPreparedAt,
    records: pairs.map((pair) => ({ recordId: pair.recordId, recordDigest: pair.digest })),
  }) as UsageManifest
}
/** Read-only delivery adapter over the already-owned local producer; no second store or journal. */
export function createUsageDeliveryView(context: UsageContext) {
  const ready = async (id: string, grant: ObserverGrant, signal: AbortSignal) => {
    signal.throwIfAborted()
    if (!context.canPublish() || context.signal.aborted || jcs(context.options.current?.(id)) !== jcs(grant))
      throw Error('observerRequestFenced')
    const control = await context.controlReady()
    const state = await control.get<SessionState>(`session/${context.key(id)}`)
    if (state?.state !== 'active' || !state.scope) throw Error('usageDeliveryUnavailable')
    // Only control bootstrap is touched before an active pre-pin/publication state is established.
    const resources = await context.ready()
    const proof = await resources.index.get<SourceProof>(`proof/${context.key(id)}`)
    if (!proof || proof.generation !== context.generation || !context.canPublish())
      throw Error('usageDeliveryUnavailable')
    signal.throwIfAborted()
    return { ...resources, proof }
  }
  const store = (
    id: string,
    current: () => ObserverGrant,
    signal: AbortSignal,
  ): Pick<UsageStore, 'read' | 'pending' | 'prepare' | 'accept'> => ({
    read: async (recordId) => (await ready(id, current(), signal)).store.read(recordId),
    pending: async (grant, limit) => (await ready(id, grant, signal)).store.pending(grant, limit),
    prepare: async (grant, pairs) => (await ready(id, grant, signal)).store.prepare(grant, pairs),
    accept: async (grant, pairs) => (await ready(id, grant, signal)).store.accept(grant, pairs),
  })
  const selection = async (
    id: string,
    grant: ObserverGrant,
    manifest: UsageManifest,
    signal: AbortSignal,
  ) => {
    const resources = await ready(id, grant, signal)
    let cursor: string | undefined
    for (;;) {
      signal.throwIfAborted()
      const page = await resources.store.preparationPage(grant, cursor)
      if (!page.selection) throw Error('replayWindowUnknown')
      cursor = page.cursor
      if (
        jcs(usageSelectionManifest(grant, page.selection.pairs, page.selection.firstPreparedAt)) ===
        jcs(manifest)
      )
        return page
    }
  }
  return {
    ready,
    store,
    selection,
    async verify(
      id: string,
      grant: ObserverGrant,
      manifest: UsageManifest,
      expectedDigest: string,
      signal: AbortSignal,
    ) {
      const { index, store, proof } = await ready(id, grant, signal)
      const page = await selection(id, grant, manifest, signal)
      const hash = createHash('sha256')
      let bytes = 0
      for (const pair of manifest.records) {
        const origin = await index.get<ObserverRecordOrigin>(`origin/${pair.recordId}`)
        if (
          !origin ||
          origin.sessionId !== id ||
          origin.historical ||
          origin.sourceCut > proof.throughSeq ||
          origin.turnStartSeq <= grant.grantCut ||
          origin.streamId !== grant.streamId ||
          origin.rulesDigest !== grant.rulesDigest
        )
          throw Error('observerGrantInactive')
        const record = await store.read(pair.recordId)
        bytes += record.length
        if (
          record.length > 16 * 1024 ||
          bytes > 256 * 1024 ||
          record.at(-1) !== 10 ||
          createHash('sha256').update(record).digest('hex') !== pair.recordDigest
        )
          throw Error('usageDeliveryInvalid')
        hash.update(record)
      }
      if (
        hash.digest('hex') !== expectedDigest ||
        !context.canPublish() ||
        jcs(await index.get(`proof/${context.key(id)}`)) !== jcs(proof)
      )
        throw Error('observerRequestFenced')
      signal.throwIfAborted()
      return sha256Hex(jcs(page.checkpoint))
    },
  }
}
export type UsageDeliveryView = ReturnType<typeof createUsageDeliveryView>
