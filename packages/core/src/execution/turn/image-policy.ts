import type { ModelRecord } from '@agnes/protocol'
import { treeBudgetApplies } from '../../child/runtime-budget.js'
import type { InlineImagePolicy } from '../../request/inline-images.js'
import { restrictedToolImages } from '../../request/tool-image-policy.js'
import type { SessionImpl, TurnMemory } from '../../step/session.js'
import { contextWindowFor } from './gate.js'

/**
 * Input tokens that optional images may fill: the window without the output the request asks for.
 * An output that is fitted to the rest of the window keeps up to a quarter of it.
 */
function imageInputRoom(s: SessionImpl, record: ModelRecord, slot: string, requested: number | undefined) {
  const window = Math.min(contextWindowFor(s, record.route, record.id, slot), record.contextWindow)
  return window - (requested ?? Math.min(record.maxTokens, window / 4))
}

/**
 * Whether admission holds the request to the window by an upper bound of its input, see
 * `admitInferenceRequest`. The provider judges any other request by its real size.
 */
async function isHeldToWindow(s: SessionImpl, model: ModelRecord) {
  return (
    (s.d.log.contextIdentity?.metadata.contextPipeline.summary ?? 'legacy') !== 'legacy' ||
    !!s.d.provider.catalogPricing?.(model.route, model.id) ||
    (await treeBudgetApplies(s))
  )
}

/** The images of a turn request. A compaction projects its next request with the same rules. */
export async function turnImagePolicy(
  s: SessionImpl,
  t: TurnMemory,
  request: {
    model: ModelRecord | undefined
    slot: string
    /** Output the caller asks for, before the limit of the preset. */
    maxTokens?: number | undefined
    attempt: number
    offered: readonly { name: string }[]
    requiredImageSeqs: ReadonlySet<number> | undefined
    imageIndices: NonNullable<InlineImagePolicy['selectedImageIndices']>
  },
): Promise<InlineImagePolicy> {
  const { model, attempt, requiredImageSeqs } = request
  const requested = request.maxTokens ?? s.preset.model.maxTokens
  return {
    model,
    ...(model
      ? {
          inputRoom: imageInputRoom(s, model, request.slot, requested),
          heldToWindow: await isHeldToWindow(s, model),
        }
      : {}),
    fitOptionalToolImages: attempt === 0,
    frozenInline: attempt > 0 && t.lastHeader?.inlineToolImages !== undefined,
    selectedImageIndices: request.imageIndices,
    ...(requiredImageSeqs ? { requiredImageSeqs } : {}),
    canRead: !!s.d.requestMedia && request.offered.some((tool) => tool.name === 'read'),
    restrictedTools: restrictedToolImages(s.d.requestMedia?.toolImages, s.key),
  }
}
