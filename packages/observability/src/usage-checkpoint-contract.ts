import type { UsageStorageBudget } from './usage-budget.js'

export type CatalogPrefix = Readonly<{
  id: string
  sequence: number
  digest: string
  segment: number
  endOffset: number
}>
export type ControlChange = Readonly<{ key: string; value: unknown }>
/** Local instance-bound result, not JSON authority or a grant. */
export type PreparedCatalog = Readonly<{ previous: CatalogPrefix | null; next: CatalogPrefix }>
export interface CheckpointedControl {
  readonly prefix: CatalogPrefix | null
  readonly pending: PreparedCatalog | undefined
  get<T>(key: string): Promise<T | undefined>
  next<T>(prefix: string, after?: string): Promise<[string, T] | undefined>
  prepare(
    changes: readonly ControlChange[],
    expected: CatalogPrefix,
    signal: AbortSignal,
  ): Promise<PreparedCatalog>
  publish(
    candidate: PreparedCatalog,
    commit: (next: CatalogPrefix, signal: AbortSignal) => Promise<void>,
    signal: AbortSignal,
  ): Promise<void>
  close(): Promise<void>
}
export type CheckpointedControlOptions = {
  directory: string
  namespace: string
  /** Trusted owner verification, not inferred from absent local files. */
  prefix: CatalogPrefix | null
  budget: UsageStorageBudget
  signal: AbortSignal
}
