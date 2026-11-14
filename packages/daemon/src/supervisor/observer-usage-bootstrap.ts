import { join } from 'node:path'
import {
  inventoryUsageStorage,
  openUsageControl,
  type UsageStorageBudget,
} from '@agnes/observability/observer'
import type { ObserverUsageOptions } from './observer-usage-context.js'
import { usagePreparationLocation } from './observer-usage-witness.js'

/** Inventory every owned component before recovery; only control capacity opens on the prepin path. */
export function usageBootstrap(
  options: ObserverUsageOptions,
  budget: UsageStorageBudget,
  signal: AbortSignal,
) {
  const root = join(options.home, 'observability', 'usage')
  let opened: Promise<Awaited<ReturnType<typeof openUsageControl>>> | undefined
  const open = async () => {
    const checkpoint = usagePreparationLocation({ ...options, root: options.privateRoot })
    if (options.storage) await options.storage.admit()
    else
      await inventoryUsageStorage({
        budget,
        signal,
        directories: ['control', 'projection', 'records'].map((name) => join(root, name)),
        files: [
          {
            account: 'outside-preparation-checkpoint',
            path: checkpoint.path,
            pendingDirectory: options.privateRoot,
          },
        ],
      })
    return openUsageControl({ directory: join(root, 'control'), budget, signal })
  }
  return {
    control: () => (opened ??= open()),
    async close() {
      await (await opened?.catch(() => undefined))?.close()
    },
  }
}
