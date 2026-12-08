import type { CompactionEngine, CompactionPlan, HookPayloadMap } from '@agnes/extension-api'
import { createCompactionThreshold } from '@agnes/extension-api'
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
          return result ? { kind: 'plan', plan: result } : null
        },
      }
    },
  }
}
