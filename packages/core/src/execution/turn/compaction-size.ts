import { canonicalJson } from '@agnes/core-common/request/hash'
import type { EventInput } from '@agnes/core-common/types'
import type { SurfaceNode } from '@agnes/core-ledger/project/surface'
import { deriveRequest, SKILL_LOADED_PREFIX } from '../../request/derive.js'
import { createEnvelopeCache } from '../../request/envelope-cache.js'
import { toProviderRequest } from '../../request/to-provider.js'
import { resolvedModelRecord } from '../../step/model-tools.js'
import type { SessionImpl } from '../../step/session.js'
import type { summaryRange, ToolCallForSummary } from './compaction-summary.js'
import { assembleRequestPrefix, estimateTokens, resolveModel } from './inference.js'
import { surfaceProducers } from './message-producers.js'

/** Compare the two message arrays through Core's provider renderer. This includes
 * role framing, call/result pairing, summary bridges and the durable notes each cut emits. */
export async function replacementSavings(
  s: SessionImpl,
  surface: readonly SurfaceNode[],
  range: ReturnType<typeof summaryRange>,
  batch: readonly EventInput[],
  replaceIndex: number,
  calls: readonly ToolCallForSummary[],
) {
  const ctx = s.operationContext()
  // One set of contributions for both surfaces; the usual inference rules decide which context
  // entries and notes each surface still needs to be told.
  const { merged, disclosed, preloaded } = await assembleRequestPrefix(s, ctx, s.op()!.meta.triggerSeq)
  const target = resolveModel(s, 'primary')
  const producers = await surfaceProducers(s, surface)
  const { id, ts } = range.nodes[0]!.event
  const envelopeCache = createEnvelopeCache() // Prospective sequence numbers are not committed identities.
  const measure = (nodes: readonly SurfaceNode[]) => {
    const derived = deriveRequest({
      kind: 'turn',
      merged,
      ...(s.d.systemPrompt ? { systemPrompt: s.d.systemPrompt } : {}),
      notes: [
        ...(preloaded
          ? [
              {
                prefix: SKILL_LOADED_PREFIX,
                text: `${preloaded.key}\n${preloaded.note}`,
                dedup: { kind: 'present' as const, key: preloaded.key },
              },
            ]
          : []),
      ],
      surface: nodes,
      disclosed,
      toolCalls: calls,
      producers,
      model: { slot: 'primary', ...target },
      contract: s.d.contractForModel?.(target) ?? s.d.contract,
      nonce: s.turn!.nonce,
      envelopeNonceFor: (seq) => s.envelopeNonceFor(seq),
      envelopeCache,
      inlineImages: {
        model: resolvedModelRecord(s.d.provider, target),
        canRead: Boolean(s.d.requestMedia && disclosed.some((tool) => tool.name === 'read')),
      },
    })
    const wire = toProviderRequest(derived.request, {
      sessionKey: s.key,
      derivedHash: derived.header.derived_hash,
    })
    return estimateTokens(canonicalJson(wire.messages))
  }
  const seq = s.lastSeq + 1 + replaceIndex
  const replacement = batch[replaceIndex]!
  const node: SurfaceNode = { seq, kind: 'summary', pinned: false, event: { id, ts, ...replacement, seq } }
  const index = surface.findIndex((n) => n.seq === range.start)
  const result = [...surface.slice(0, index), node, ...surface.slice(index + range.seqs.length)]
  return measure(surface) - measure(result)
}
