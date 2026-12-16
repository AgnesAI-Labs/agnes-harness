import { canonicalJson } from '@agnes/core-common/request/hash'
import type { EventInput } from '@agnes/core-common/types'
import type { SurfaceNode } from '@agnes/core-ledger/project/surface'
import type { PromptSection } from '../../request/contribute.js'
import { deriveRequest, HOOK_CONTEXT_PREFIX, SKILL_LOADED_PREFIX } from '../../request/derive.js'
import { createEnvelopeCache } from '../../request/envelope-cache.js'
import { usesReminders } from '../../request/reminder.js'
import { toProviderRequest } from '../../request/to-provider.js'
import { resolvedModelRecord } from '../../step/model-tools.js'
import type { SessionImpl } from '../../step/session.js'
import type { summaryRange, ToolCallForSummary } from './compaction-summary.js'
import { pendingHookDataRow } from './hook-data-note.js'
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
  beforeSections: PromptSection[],
  afterSections: (nodes: readonly SurfaceNode[]) => PromptSection[],
) {
  const ctx = s.operationContext()
  const { merged, disclosed, additionalContext, untrustedContext, preloaded } = await assembleRequestPrefix(
    s,
    ctx,
    s.op()!.meta.triggerSeq,
    undefined,
    'request',
    beforeSections,
  )
  // Freeze the contributors for both surfaces. Rebuild the two Core projections for
  // the cut, then let the usual inference rules decide which notes each surface needs.
  const external = merged.sections.filter(
    (section) =>
      section.source !== 'core' || !['core:permissions', 'core:session-rules'].includes(section.id),
  )
  const target = resolveModel(s, 'primary')
  const producers = await surfaceProducers(s, surface)
  const { id, ts } = range.nodes[0]!.event
  const envelopeCache = createEnvelopeCache() // Prospective sequence numbers are not committed identities.
  const measure = (nodes: readonly SurfaceNode[], sections: PromptSection[], nextSeq: number) => {
    const pending = pendingHookDataRow(s, nodes, untrustedContext)
    const hookNode: SurfaceNode | undefined = pending && {
      seq: nextSeq,
      kind: 'user',
      pinned: false,
      event: { ...pending, id, ts, seq: nextSeq },
    }
    const derived = deriveRequest({
      kind: 'turn',
      ...(usesReminders(s.preset) ? { reminders: true } : {}),
      ...(s.preset.model.untrustedEnvelope === false ? { plainUntrusted: true } : {}),
      merged: { ...merged, sections },
      notes: [
        { prefix: HOOK_CONTEXT_PREFIX, text: additionalContext, dedup: { kind: 'latest' } },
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
      surface: hookNode ? [...nodes, hookNode] : nodes,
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
  const nextSeq = s.lastSeq + 1
  const seq = nextSeq + replaceIndex
  const replacement = batch[replaceIndex]!
  const node: SurfaceNode = { seq, kind: 'summary', pinned: false, event: { id, ts, ...replacement, seq } }
  const index = surface.findIndex((n) => n.seq === range.start)
  const result = [...surface.slice(0, index), node, ...surface.slice(index + range.seqs.length)]
  const candidateSections = [...external, ...afterSections(result)].sort((a, b) => a.order - b.order)
  return (
    measure(surface, merged.sections, nextSeq) - measure(result, candidateSections, nextSeq + batch.length)
  )
}
