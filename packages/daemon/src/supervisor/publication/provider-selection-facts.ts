import { PackageError } from '@agnes/package-manager'
import type { WorkerPool } from '../worker-pool.js'

type ProviderSelection = Readonly<{
  kind: string
  provider: string
  sourcePackage: string
  containers: number
}>

export type ReadProviderSelections = () => Promise<readonly ProviderSelection[]>

function isProviderSelection(value: unknown): value is ProviderSelection {
  if (!value || typeof value !== 'object') return false
  const selection = value as Partial<ProviderSelection>
  return (
    typeof selection.kind === 'string' &&
    typeof selection.provider === 'string' &&
    typeof selection.sourcePackage === 'string' &&
    typeof selection.containers === 'number' &&
    Number.isSafeInteger(selection.containers) &&
    selection.containers > 0
  )
}

export async function readRunningProviderSelections(
  pool: Pick<WorkerPool, 'businessWorker'>,
): Promise<readonly ProviderSelection[]> {
  const worker = pool.businessWorker()
  if (!worker) return []
  const result = await worker.link.command('session.providerSelections', {}, { timeoutMs: 3000 })
  if (
    pool.businessWorker()?.link !== worker.link ||
    !Array.isArray(result) ||
    !result.every(isProviderSelection)
  )
    throw new Error('Provider selections are unavailable')
  return result
}

export function providerSelectionFacts(read?: ReadProviderSelections) {
  return async (packageId: string, operation: string): Promise<readonly string[]> => {
    if (!read || (operation !== 'disable' && operation !== 'remove')) return []
    try {
      const selections = await read()
      return [
        ...new Set(
          selections
            .filter((selection) => selection.sourcePackage === packageId)
            .map(({ kind, provider }) => `providers.${kind}:${provider}`),
        ),
      ].sort()
    } catch {
      throw new PackageError('E_API_RANGE', 'provider selection authority is unavailable', {
        detail: { blockers: [{ code: 'generation', references: ['reference-authority-unavailable'] }] },
      })
    }
  }
}
