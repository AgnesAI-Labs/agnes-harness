import type { CompactionEngine, CompactionPlan, HookPayloadMap } from '@agnes/extension-api'
import { createCompactionThreshold } from '@agnes/extension-api'
import { activeOpening, chooseCut } from './cut.js'
import { buildCompactionPlan } from './plan.js'
import { type CompactionQualityConfig, prepareCompaction, resolveCompactionQualityConfig } from './prepare.js'

export type { CompactionQualityConfig } from './prepare.js'
export { resolveCompactionQualityConfig } from './prepare.js'

/**
 * Preserve the package-owned planner and public default threshold policy.
 * The optional quality config is an engine argument. Host still calls this with the planner only,
 * so production uses the defaults until a caller passes thresholds through.
 */
export function createDefaultCompactionEngine(
  plan: (
    payload: HookPayloadMap['before_compact'],
    config: Readonly<{ keepRecentTokens: number }>,
  ) => CompactionPlan | null | Promise<CompactionPlan | null> = buildCompactionPlan,
  config?: Partial<CompactionQualityConfig>,
): CompactionEngine {
  const quality = resolveCompactionQualityConfig(config)
  return {
    id: 'default',
    version: '1.0.0',
    create: () => {
      const shouldCompact = createCompactionThreshold()
      return {
        shouldCompact,
        async compact(input, ports) {
          const prepared = prepareCompaction(input, quality)
          if (prepared && (!input.contextPipeline || input.contextPipeline.summary === 'legacy'))
            return prepared
          ports.signal.throwIfAborted()
          const payload =
            input.contextPipeline && input.contextPipeline.summary !== 'legacy'
              ? { ...input.beforeCompact, structuredConversation: input.conversation }
              : input.beforeCompact
          const result = await plan(payload, { keepRecentTokens: input.budget.keepRecentTokens })
          if (prepared) return { ...prepared, fallbackPlan: result }
          if (!result) return null
          // Only this planner offers a shorter whole-turn prefix for a plain manual
          // request. A lossless table or a later boundary still requires an automatic plan.
          if (
            plan === buildCompactionPlan &&
            input.contextPipeline &&
            input.contextPipeline.summary !== 'legacy'
          ) {
            if (payload.reason === 'requested' && !payload.customInstructions)
              return { kind: 'plan', plan: result, preferCompleteCitations: true }
            if (payload.reason !== 'threshold') return { kind: 'plan', plan: result }
            const last = chooseCut(
              input.beforeCompact.getSurface(),
              0,
              true,
              activeOpening(input.conversation),
            )
            return {
              kind: 'plan',
              plan: result,
              tryRecords: true,
              ...(last && last.keepFromSeq !== result.keepFromSeq
                ? { completedThrough: last.summarizeRange[1] }
                : {}),
            }
          }
          return { kind: 'plan', plan: result }
        },
      }
    },
  }
}
