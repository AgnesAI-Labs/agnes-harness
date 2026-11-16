import { createHash } from 'node:crypto'
import type { ObserverRecordOrigin } from '@agnes/core-ledger/project/observer-projection'
import {
  createIngestManifest,
  type UsageManifest,
  type UsagePair,
  type UsagePreparationPage,
  type UsageReceipt,
  type UsageStore,
  validateIngestAck,
} from '@agnes/observability/observer'
import {
  jcs,
  type ObserverGrant,
  type ObserverPrepared,
  type ObserverReceipt,
  sha256Hex,
} from '@agnes/protocol'
import { neverIssuedDeliveryWrite, type ObserverDeliveryExecution } from './observer-delivery-capabilities.js'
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
type Resources = Awaited<ReturnType<UsageContext['ready']>> & { proof: SourceProof }

async function usageResources(context: UsageContext, id: string, grant: ObserverGrant, signal: AbortSignal) {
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

const select = async (
  resources: Resources,
  grant: ObserverGrant,
  match: (manifest: UsageManifest) => boolean,
  signal: AbortSignal,
) => {
  let cursor: string | undefined
  for (;;) {
    signal.throwIfAborted()
    const page = await resources.store.preparationPage(grant, cursor)
    if (!page.selection) throw Error('replayWindowUnknown')
    cursor = page.cursor
    const manifest = usageSelectionManifest(grant, page.selection.pairs, page.selection.firstPreparedAt)
    if (match(manifest)) return { page, manifest }
  }
}

const bounded = (value: unknown, bytes: number) => {
  if (Buffer.byteLength(jcs(value)) > bytes) throw Error('observerMixedProofUnavailable')
}
type Capture = {
  id: string
  grant: ObserverGrant
  manifest: UsageManifest
  receipt?: UsageReceipt
  resources: Resources
  page: UsagePreparationPage
  origins: readonly ObserverRecordOrigin[]
  originalDrained: boolean
  witnessed: boolean
  release(): void
  metadata?: { sourceProof: { throughSeq: number; integrityDigest: string }; committed(): void }
}

// The same canonical-byte and original origin checks serve delivery and metadata repair.
const verifyRecords = async (
  id: string,
  grant: ObserverGrant,
  manifest: UsageManifest,
  proof: SourceProof,
  store: UsageStore,
  originAt: (index: number, recordId: string) => Promise<ObserverRecordOrigin | undefined>,
  signal: AbortSignal,
) => {
  const hash = createHash('sha256')
  let bytes = 0
  for (const [index, pair] of manifest.records.entries()) {
    signal.throwIfAborted()
    const origin = await originAt(index, pair.recordId)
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
    // This is the already-open original store: its committed location controls allocation.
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
  signal.throwIfAborted()
  return hash.digest('hex')
}

function usageStore(
  context: UsageContext,
  id: string,
  current: () => ObserverGrant,
  signal: AbortSignal,
): Pick<UsageStore, 'read' | 'pending' | 'prepare' | 'accept'> {
  return {
    read: async (recordId) => (await usageResources(context, id, current(), signal)).store.read(recordId),
    pending: async (grant, limit) =>
      (await usageResources(context, id, grant, signal)).store.pending(grant, limit),
    prepare: async (grant, pairs) =>
      (await usageResources(context, id, grant, signal)).store.prepare(grant, pairs),
    accept: async (grant, pairs) =>
      (await usageResources(context, id, grant, signal)).store.accept(grant, pairs),
  }
}

async function usageSelection(
  context: UsageContext,
  id: string,
  grant: ObserverGrant,
  manifest: UsageManifest,
  signal: AbortSignal,
) {
  return (
    await select(
      await usageResources(context, id, grant, signal),
      grant,
      (candidate) => jcs(candidate) === jcs(manifest),
      signal,
    )
  ).page
}

/** Read-only delivery adapter over the already-owned local producer; no second store or journal. */
export function createUsageDeliveryView(context: UsageContext) {
  const ready = (id: string, grant: ObserverGrant, signal: AbortSignal) =>
    usageResources(context, id, grant, signal)
  const held = new Set<Capture>()
  let capturing = 0
  const finish = (capture: Capture) => {
    if (capture.originalDrained && capture.witnessed && held.delete(capture)) capture.release()
  }
  const capture = async (
    id: string,
    grant: ObserverGrant,
    batchId: string,
    signal: AbortSignal,
  ): Promise<Capture> => {
    if (!context.retainedResources() || held.size + capturing >= 2 || !context.options.reserveRecovery)
      throw Error('observerMixedProofUnavailable')
    // Reserve before opening the original selection or retaining its proof/origins.
    const release = context.options.reserveRecovery(
      { sessionId: id, batchId, generation: context.generation },
      64,
      128 * 1024,
    )
    capturing++
    try {
      const resources = await ready(id, grant, signal)
      const { page, manifest } = await select(
        resources,
        grant,
        (candidate) => candidate.batchId === batchId,
        signal,
      )
      bounded(page, 16 * 1024)
      bounded(manifest, 16 * 1024)
      bounded({ grant, proof: resources.proof, generation: context.generation }, 16 * 1024)
      if (manifest.records.length > 64) throw Error('observerMixedProofUnavailable')
      const origins: ObserverRecordOrigin[] = []
      for (const pair of manifest.records) {
        const origin = await resources.index.get<ObserverRecordOrigin>(`origin/${pair.recordId}`)
        if (!origin) throw Error('observerGrantInactive')
        bounded(origin, 1024)
        origins.push(structuredClone(origin))
      }
      if (
        !context.canPublish() ||
        jcs(await resources.index.get(`proof/${context.key(id)}`)) !== jcs(resources.proof)
      )
        throw Error('observerRequestFenced')
      const result: Capture = {
        id,
        grant: structuredClone(grant),
        manifest: structuredClone(manifest),
        resources: { ...resources, proof: structuredClone(resources.proof) },
        page: structuredClone(page),
        origins,
        originalDrained: false,
        witnessed: false,
        release,
      }
      held.add(result)
      return result
    } catch (error) {
      release()
      throw error
    } finally {
      capturing--
    }
  }
  const verifyCapture = async (packet: Capture, signal: AbortSignal) => {
    if (
      context.signal.aborted ||
      packet.resources.proof.generation !== context.generation ||
      !held.has(packet)
    )
      throw Error('observerMixedProofUnavailable')
    return verifyRecords(
      packet.id,
      packet.grant,
      packet.manifest,
      packet.resources.proof,
      packet.resources.store,
      async (index) => packet.origins[index],
      signal,
    )
  }

  return {
    ready,
    store: (id: string, current: () => ObserverGrant, signal: AbortSignal) =>
      usageStore(context, id, current, signal),
    selection: (id: string, grant: ObserverGrant, manifest: UsageManifest, signal: AbortSignal) =>
      usageSelection(context, id, grant, manifest, signal),
    async withRecoveryProof(
      id: string,
      grant: ObserverGrant,
      manifest: UsageManifest,
      expectedDigest: string,
      receipt: UsageReceipt | undefined,
      signal: AbortSignal,
      owner: object,
      original: (checkpointDigest: string) => ObserverDeliveryExecution,
    ) {
      const packet = await capture(id, grant, manifest.batchId, signal)
      let execution: ObserverDeliveryExecution | undefined,
        succeeded = false,
        began = false
      try {
        if (
          jcs(packet.manifest) !== jcs(manifest) ||
          (await verifyCapture(packet, signal)) !== expectedDigest
        )
          throw Error('observerRequestFenced')
        if (
          !context.canPublish() ||
          jcs(await packet.resources.index.get(`proof/${context.key(id)}`)) !== jcs(packet.resources.proof)
        )
          throw Error('observerRequestFenced')
        if (receipt) {
          bounded(
            { grant: packet.grant, proof: packet.resources.proof, generation: context.generation, receipt },
            16 * 1024,
          )
          packet.receipt = structuredClone(receipt)
        }
        began = true
        execution = original(sha256Hex(jcs(packet.page.checkpoint)))
        const result = await execution.result
        succeeded = true
        return result
      } finally {
        // This exact owned execution includes inspect/queue/command/reconciliation, never outward cancellation.
        if (execution) await execution.drained
        packet.originalDrained = true
        if (!began || succeeded || (execution && neverIssuedDeliveryWrite(owner, execution)))
          packet.witnessed = true
        finish(packet)
      }
    },
    async verifyRecovery(id: string, control: ObserverPrepared | ObserverReceipt, signal: AbortSignal) {
      if (control.channel !== 'usage') throw Error('observerMixedProofUnavailable')
      let packet = [...held].find(
        (candidate) => candidate.id === id && candidate.manifest.batchId === control.batchId,
      )
      if (!packet) {
        const grant = context.options.current?.(id)
        if (grant?.channel !== 'usage') throw Error('observerMixedProofUnavailable')
        packet = await capture(id, grant, control.batchId, signal)
        packet.originalDrained = true
      }
      if ('records' in control) {
        if (jcs(packet.manifest) !== jcs(control)) throw Error('observerMixedProofUnavailable')
      } else {
        validateIngestAck(packet.manifest, control)
        if (
          jcs(packet.receipt ?? null) !== jcs(control) &&
          (!control.accepted.length ||
            control.accepted.some(
              (pair) =>
                !packet.page.selection?.accepted.some(
                  (accepted) => accepted.recordId === pair.recordId && accepted.digest === pair.recordDigest,
                ),
            ))
        )
          throw Error('observerMixedProofUnavailable')
      }
      await verifyCapture(packet, signal)
      const original = packet
      original.metadata ??= {
        sourceProof: {
          throughSeq: original.resources.proof.throughSeq,
          integrityDigest: original.resources.proof.integrityDigest,
        },
        committed() {
          original.witnessed = true
          finish(original)
        },
      }
      return original.metadata
    },
    async verify(
      id: string,
      grant: ObserverGrant,
      manifest: UsageManifest,
      expectedDigest: string,
      signal: AbortSignal,
    ) {
      const { index, store, proof } = await ready(id, grant, signal)
      const page = await usageSelection(context, id, grant, manifest, signal)
      const digest = await verifyRecords(
        id,
        grant,
        manifest,
        proof,
        store,
        async (_index, recordId) => index.get<ObserverRecordOrigin>(`origin/${recordId}`),
        signal,
      )
      if (
        digest !== expectedDigest ||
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
