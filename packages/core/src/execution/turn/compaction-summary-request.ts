import { canonicalJson } from '@agnes/core-common/request/hash'
import { CoreError } from '@agnes/core-common/types'
import type { ThinkingLevel } from '@agnes/protocol'
import { attachmentSurface } from '../../request/attachment-surface.js'
import { freezeContextHistory } from '../../request/context-history.js'
import { bindWire } from '../../request/context-send.js'
import { deriveRequest } from '../../request/derive.js'
import { toProviderRequest } from '../../request/to-provider.js'
import { applyBeforeRequestPatches } from '../../request/transforms.js'
import { resolvedModelRecord } from '../../step/model-tools.js'
import type { SessionImpl } from '../../step/session.js'
import {
  type CompactionPlan,
  type Prefix,
  SUMMARY_NO_TOOLS_PREAMBLE,
  type SummarySegment,
  type ToolCallForSummary,
} from './compaction-summary.js'
import { estimateTokens, wireInputUpperBound } from './inference.js'
import { surfaceProducers } from './message-producers.js'

export function supportedThinking(
  s: SessionImpl,
  target: { route: string; model: string },
  levels: ThinkingLevel[],
) {
  const record = resolvedModelRecord(s.d.provider, target)
  if (!record?.reasoning || !record.thinkingLevelMap) return undefined
  const map = record.thinkingLevelMap as Record<string, string>
  return levels.find(
    (level) => Object.hasOwn(map, level) && typeof map[level] === 'string' && map[level]?.trim(),
  )
}

export async function summaryRequest(
  s: SessionImpl,
  plan: CompactionPlan,
  segment: SummarySegment,
  calls: readonly ToolCallForSummary[],
  target: { route: string; model: string },
  prefix: Prefix,
  options?: { thinking?: ThinkingLevel },
) {
  const t = s.turn
  if (!t) throw new CoreError('E_RELATION', 'compaction outside an active turn')
  const thinking =
    options?.thinking ??
    s.preset.model.thinking.compaction ??
    supportedThinking(s, target, ['off', 'minimal', 'low'])
  const system = plan.prompts.system
  const taskInstruction = segment.wide
    ? `${SUMMARY_NO_TOOLS_PREAMBLE}\n\n${system}\n\n${segment.instruction}`
    : segment.instruction
  const history = await freezeContextHistory(s)
  const nodes = segment.nodes
  const producers = await surfaceProducers(s, nodes)
  const model = resolvedModelRecord(s.d.provider, target)
  const prepared = await attachmentSurface(s, nodes, { model, history: 'summary' })
  const quoteNode =
    segment.quote && nodes.includes(segment.quote.node)
      ? prepared.surface.find((node) => node.seq === segment.quote!.node.seq)
      : undefined
  const derive = (instruction: string) =>
    deriveRequest({
      history,
      kind: 'summary',
      inlineImages: {
        model,
        canRead: false,
      },
      merged: { tools: [], sections: [], entries: [] },
      surface: prepared.surface,
      disclosed: [],
      toolCalls: calls,
      producers,
      model: {
        slot: 'compaction',
        ...target,
        ...(thinking === undefined ? {} : { thinking }),
      },
      contract: Object.freeze({ ...(s.d.contractForModel?.(target) ?? s.d.contract) }),
      nonce: t.nonce,
      envelopeNonceFor: (nodeSeq) => s.envelopeNonceFor(nodeSeq),
      envelopeCache: s.envelopeCache,
      ...(segment.wide
        ? {
            mintedPrefix: prefix,
            ...(prefix.memoryRevision === undefined ? {} : { memoryRevision: prefix.memoryRevision }),
          }
        : {}),
      summaryPlan: {
        ...(segment.wide ? {} : { system }),
        instruction,
        ...(segment.quote ? { quote: { ...segment.quote, node: quoteNode ?? segment.quote.node } } : {}),
      },
    })
  let derived = derive(taskInstruction)
  derived = applyBeforeRequestPatches(derived, [
    { ext: 'core:compaction', patch: { maxTokens: plan.maxTokens } },
  ])
  const wire = toProviderRequest(derived.request, {
    sessionKey: s.key,
    derivedHash: derived.header.derived_hash,
  })
  bindWire(wire, history)
  return { derived, wire }
}

export function summaryInputTokens(wire: Awaited<ReturnType<typeof summaryRequest>>['wire']): number {
  return (
    wireInputUpperBound(wire) ??
    estimateTokens(canonicalJson({ system: wire.system, tools: wire.tools, messages: wire.messages }))
  )
}
