import type { CompactionEngine, CompactionPlan, HookPayloadMap } from '@agnes/extension-api'
import { createCompactionThreshold } from '@agnes/extension-api'
import { buildCompactionPlan } from './plan.js'

/** The package-owned planner behind the public default threshold policy. */
export function createDefaultCompactionEngine(
  plan: (
    payload: HookPayloadMap['before_compact'],
    config: Readonly<{ keepRecentTokens: number }>,
  ) => CompactionPlan | null | Promise<CompactionPlan | null> = buildCompactionPlan,
): CompactionEngine {
  return {
    id: 'default',
    version: '1.0.0',
    create: () => {
      const shouldCompact = createCompactionThreshold()
      return {
        shouldCompact,
        async compact(input, ports) {
          ports.signal.throwIfAborted()
          const result = await plan(input.beforeCompact, { keepRecentTokens: input.budget.keepRecentTokens })
          return result && { kind: 'plan', plan: result }
        },
      }
    },
  }
}
