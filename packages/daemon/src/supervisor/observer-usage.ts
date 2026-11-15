import { createUsageContext, type ObserverUsageOptions } from './observer-usage-context.js'
import { createUsageDeliveryView } from './observer-usage-delivery-view.js'
import { createUsageManagement } from './observer-usage-management.js'
import { createUsageMaterializer } from './observer-usage-materializer.js'

export type { ObserverUsageOptions, UsageLocalStatus } from './observer-usage-context.js'
/** Default local producer. All source/writer work is outside page callbacks. */
export function createObserverUsageOwner(options: ObserverUsageOptions) {
  const context = createUsageContext(options),
    materializer = createUsageMaterializer(context)
  return {
    ...materializer,
    otlpIndex: async () => ({ generation: context.generation, index: (await context.ready()).index }),
    delivery: createUsageDeliveryView(context),
    ...createUsageManagement(context, materializer),
    sourceUnavailable: context.sourceUnavailable,
    close: context.close,
  }
}
