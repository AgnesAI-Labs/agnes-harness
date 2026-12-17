import type { CompactionEngine, CompactionPlan, HookPayloadMap } from '@agnes/extension-api'
import { createCompactionThreshold } from '@agnes/extension-api'
import { activeOpening, chooseCut, planningSurface } from './cut.js'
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
          const structured = !!input.contextPipeline && input.contextPipeline.summary !== 'legacy'
          const payload = structured
            ? { ...input.beforeCompact, structuredConversation: input.conversation }
            : input.beforeCompact
          const result = await plan(payload, { keepRecentTokens: input.budget.keepRecentTokens })
          const defaultStructured = plan === buildCompactionPlan && structured
          const opening = defaultStructured ? activeOpening(input.conversation) : undefined
          const last =
            defaultStructured && result && (payload.reason === 'threshold' || payload.reason === 'overflow')
              ? chooseCut(
                  planningSurface(input.beforeCompact.getSurface(), input.conversation, opening),
                  0,
                  true,
                  opening,
                )
              : null
          const offer =
            last &&
            result &&
            last.summarizeRange[0] === result.summarizeRange[0] &&
            last.keepFromSeq !== result.keepFromSeq
              ? { completedThrough: last.summarizeRange[1] }
              : {}
          if (prepared) return { ...prepared, fallbackPlan: result, ...offer }
          if (!result) return null
          // Only this planner offers a shorter whole-turn prefix for a plain manual
          // request. A lossless table or a later boundary still requires an automatic plan.
          if (defaultStructured) {
            if (payload.reason === 'requested' && !payload.customInstructions)
              return { kind: 'plan', plan: result, preferCompleteCitations: true }
            if (payload.reason === 'overflow') return { kind: 'plan', plan: result, ...offer }
            if (payload.reason !== 'threshold') return { kind: 'plan', plan: result }
            return { kind: 'plan', plan: result, tryRecords: true, ...offer }
          }
          return { kind: 'plan', plan: result }
        },
      }
    },
  }
}
