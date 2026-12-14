// The default engine is registered by Host from the owning package's module export.
export type { CompactionQualityConfig } from './engine.js'
export { createDefaultCompactionEngine, resolveCompactionQualityConfig } from './engine.js'
export { buildCompactionPlan } from './plan.js'
